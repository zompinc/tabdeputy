//! The browser tools: what each MCP tool call sends the extension and how its
//! answer becomes a result. Ported from `MCPSafari`'s Swift server; see
//! `THIRD_PARTY_NOTICES.md`.
//!
//! A call goes: [`params::preflight`] (every argument checked against the
//! tool's own rules and its advertised schema), then the action lock for any
//! tool not annotated read-only, then its handler, which sends one or more
//! requests through [`Tools::send`].

pub mod args;
pub mod catalog;
mod files;
pub mod handle;
mod handlers;
mod handoff;
mod native_input;
pub mod params;
mod recording;
pub mod result;
pub mod run_steps;
mod screenshot;

use std::{
    pin::Pin,
    sync::{
        Arc, Mutex as StdMutex, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use rmcp::model::CallToolResult;
use serde_json::{Value, json};
use tokio::{sync::Mutex, time::Instant};

use crate::bridge::{Bridge, Reply, ToolError};

use self::{
    args::Args,
    handle::{TabHandle, parse_browser},
    result::{HIDDEN_PAGE_NOTE, append_text, input_failure, set_structured, simple_failure},
};

/// Default time a request may take, in seconds.
const DEFAULT_TIMEOUT: f64 = 30.0;

/// The server's tool state. One per MCP session.
pub struct Tools {
    bridge: Arc<Bridge>,
    /// The profile of the tab pinned with `select_tab`, which calls naming no
    /// tab go to when several profiles are connected.
    pinned_browser: StdMutex<Option<u32>>,
    /// Held for the whole of every call to a tool not annotated read-only, so
    /// two actions never interleave: a click's post-action wait must not see
    /// the page another call just navigated. Read-only tools run alongside.
    /// A `run_steps` batch holds it once for all its steps.
    action_lock: Mutex<()>,
    /// Whether `upload_file` and `drop_file` may read paths: over stdio the
    /// agent shares this computer, over HTTP it is on another.
    local_files: bool,
    /// The `record_gif` recording, while one is on.
    recording: StdMutex<Option<recording::Recording>>,
    /// The `ask_human` hand-off, while one is on.
    handoff: StdMutex<Option<handoff::Handoff>>,
    /// These tools, for the hand-off page, which calls them as an agent
    /// would.
    me: Weak<Tools>,
}

/// The tab a call resolved and what it should report, shared by the requests
/// one tool call makes. A `run_steps` step gets its own, sharing the batch's
/// deadline and pin.
#[derive(Default)]
struct CallCtx {
    /// When a `run_steps` batch must be done.
    deadline: Option<Instant>,
    /// The first tab a batch resolved, which later steps that name none use.
    batch_pin: Option<Arc<StdMutex<Option<TabHandle>>>>,
    /// The page said it wasn't showing.
    saw_hidden: AtomicBool,
    /// The last tab a request of this call resolved.
    acted_on: StdMutex<Option<TabHandle>>,
    /// Which profile a call naming no tab went to, when there was a choice.
    browser_note: StdMutex<Option<String>>,
}

impl CallCtx {
    /// Seconds left before the batch deadline; unbounded outside a batch.
    fn remaining(&self) -> f64 {
        self.deadline.map_or(f64::INFINITY, |d| {
            d.saturating_duration_since(Instant::now()).as_secs_f64()
        })
    }

    /// The time a request may take: `default`, cut to what the batch has left.
    fn bridge_timeout(&self, default: f64) -> f64 {
        default.min(self.remaining()).max(0.1)
    }

    /// A step context sharing this one's batch.
    fn step(&self) -> Self {
        Self {
            deadline: self.deadline,
            batch_pin: self.batch_pin.clone(),
            ..Self::default()
        }
    }
}

/// `args` aimed at `tab` when the caller named no tab, so the follow-ups of
/// an action (wait, trace, snapshot) go where the action went, not to
/// whatever is selected by then.
fn pinned(args: &Args, tab: Option<TabHandle>) -> Args {
    let mut args = args.clone();
    if let Some(tab) = tab
        && args.get("tabId").is_none_or(Value::is_null)
    {
        args.insert("tabId".into(), json!(tab.to_string()));
    }
    args
}

/// A request's answer, with the tab it resolved named as a handle.
struct Sent {
    reply: Reply,
    tab: Option<TabHandle>,
}

impl Tools {
    /// Tools that reach the browser through `bridge`, reading the files an
    /// agent names by path only if `local_files`.
    pub fn new(bridge: Arc<Bridge>, local_files: bool) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            bridge,
            pinned_browser: StdMutex::new(None),
            action_lock: Mutex::new(()),
            local_files,
            recording: StdMutex::new(None),
            handoff: StdMutex::new(None),
            me: me.clone(),
        })
    }

    /// Runs one MCP tool call. Boxed, with its type spelled out, because
    /// `ask_human`'s page calls tools from within the call that started it,
    /// and an `async fn` can't contain itself.
    pub fn call<'a>(
        &'a self,
        name: &'a str,
        args: Args,
    ) -> Pin<Box<dyn Future<Output = CallToolResult> + Send + 'a>> {
        Box::pin(self.call_now(name, args))
    }

    async fn call_now(&self, name: &str, args: Args) -> CallToolResult {
        let Some(def) = catalog::find(name) else {
            return simple_failure(&ToolError::new(
                "unknown_tool",
                format!("Unknown tool: {name}"),
                "list_tools",
            ));
        };
        if let Err(e) = params::preflight(name, &args) {
            return simple_failure(&input_failure(&e));
        }
        let ctx = CallCtx::default();
        // ask_human waits while the user acts through the other tools, which
        // take the lock themselves.
        if def.read_only() || name == "ask_human" {
            self.dispatch(&ctx, name, &args).await
        } else {
            let _guard = self.action_lock.lock().await;
            let result = self.dispatch(&ctx, name, &args).await;
            // A run_steps batch adds a frame after each step instead.
            if !matches!(name, "run_steps" | "record_gif") {
                let acted_on = *lock(&ctx.acted_on);
                self.record_frame_after(acted_on).await;
            }
            result
        }
    }

    /// Runs a tool whose arguments are already checked, then notes on its
    /// result the tab it acted on, a hidden page, and the profile chosen.
    async fn dispatch(&self, ctx: &CallCtx, tool: &str, args: &Args) -> CallToolResult {
        let result = if tool == "run_steps" {
            self.run_steps(ctx, args).await
        } else {
            self.dispatch_one(ctx, tool, args).await
        };
        let mut result = result.unwrap_or_else(|e| simple_failure(&e));
        finish(ctx, &mut result);
        result
    }

    /// Picks the profile a call naming no tab goes to: the one of the tab
    /// pinned with `select_tab` if it is still connected, else the lowest
    /// handle.
    async fn resolve_browser(&self, ctx: &CallCtx) -> Result<u32, ToolError> {
        let mut connected: Vec<u32> = self
            .bridge
            .refresh()
            .await
            .iter()
            .filter_map(|h| parse_browser(&h.handle))
            .collect();
        connected.sort_unstable();
        let Some(&lowest) = connected.first() else {
            return Err(no_browser());
        };
        let pinned = (*lock(&self.pinned_browser)).filter(|p| connected.contains(p));
        let (chosen, why) = match pinned {
            Some(p) => (p, "the profile of the tab pinned with select_tab"),
            None => (lowest, "the lowest handle"),
        };
        if connected.len() > 1 {
            let list = connected
                .iter()
                .map(|b| format!("b{b}"))
                .collect::<Vec<_>>()
                .join(", ");
            *lock(&ctx.browser_note) = Some(format!(
                "Several browser profiles are connected ({list}); this call went to b{chosen}, \
                 {why}. Pass tabId to choose another."
            ));
        }
        Ok(chosen)
    }

    /// Sends `method` for a call with arguments `args`: to the profile its
    /// `tabId` names, with the numeric tab id, or else to the profile
    /// [`Tools::resolve_browser`] picks, with no tab, for the extension to
    /// resolve.
    async fn send(
        &self,
        ctx: &CallCtx,
        method: &str,
        args: &Args,
        mut params: params::Params,
        timeout: Option<f64>,
    ) -> Result<Sent, ToolError> {
        let handle = TabHandle::resolve(args.get("tabId")).map_err(|e| input_failure(&e))?;
        let browser = match handle {
            Some(h) => {
                params.insert("tabId".into(), json!(h.tab));
                // Connects to a host that started since the last call.
                self.bridge.refresh().await;
                h.browser
            }
            None => self.resolve_browser(ctx).await?,
        };
        let timeout = ctx.bridge_timeout(timeout.unwrap_or(DEFAULT_TIMEOUT));
        let reply = self
            .bridge
            .request(
                &format!("b{browser}"),
                method,
                Value::Object(params),
                Duration::from_secs_f64(timeout),
            )
            .await;
        match reply {
            Ok(reply) => {
                if reply.page_hidden {
                    ctx.saw_hidden.store(true, Ordering::Relaxed);
                }
                let tab = reply.resolved_tab_id.map(|tab| TabHandle { browser, tab });
                if let Some(tab) = tab {
                    *lock(&ctx.acted_on) = Some(tab);
                    if let Some(pin) = &ctx.batch_pin {
                        lock(pin).get_or_insert(tab);
                    }
                }
                Ok(Sent { reply, tab })
            }
            Err(e) => {
                // A page_hidden or page_not_responding failure says why
                // already, in more detail than the note could.
                if e.page_hidden && !["page_hidden", "page_not_responding"].contains(&&*e.code) {
                    ctx.saw_hidden.store(true, Ordering::Relaxed);
                }
                Err(e)
            }
        }
    }
}

/// Notes the acted-on tab, a hidden page and the chosen profile on a result.
fn finish(ctx: &CallCtx, result: &mut CallToolResult) {
    if let Some(tab) = *lock(&ctx.acted_on) {
        set_structured(result, "tabId", json!(tab.to_string()));
        append_text(result, format!("Tab: {tab}"));
    }
    if ctx.saw_hidden.load(Ordering::Relaxed) {
        set_structured(result, "pageVisibility", json!("hidden"));
        append_text(result, HIDDEN_PAGE_NOTE);
    }
    if let Some(note) = lock(&ctx.browser_note).take() {
        append_text(result, note);
    }
}

fn no_browser() -> ToolError {
    ToolError::new(
        "no_browser",
        "No browser is connected to tabdeputy. Call status for how to connect one.",
        "call_status",
    )
}

/// What `status` tells the agent when no browser is connected. On Android
/// the add-on dials `tabdeputy serve`, so there is nothing to install.
fn no_browser_hint(on_android: bool) -> &'static str {
    if on_android {
        "No browser is connected. In Firefox, open tabdeputy's options, enter the \
         port and pairing code that the tabdeputy app (or `tabdeputy serve`) shows, \
         and choose Connect. Firefox must be on screen."
    } else {
        "No browser is connected. Check that the tabdeputy extension is installed \
         and enabled, and that `tabdeputy install` has been run; `tabdeputy doctor` \
         checks both."
    }
}

/// Whether this runs on Android: in the tabdeputy app, built for Android, or in
/// Termux, whose Linux build sees the `ANDROID_ROOT` Android sets for every
/// process.
fn on_android() -> bool {
    cfg!(target_os = "android") || std::env::var_os("ANDROID_ROOT").is_some()
}

/// Locks a std mutex, ignoring poisoning: nothing here can leave the data
/// inconsistent if it panics.
fn lock<T>(m: &StdMutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::testing::{self, Handler};

    #[test]
    fn the_no_browser_hint_fits_the_device() {
        let desktop = no_browser_hint(false);
        assert!(desktop.contains("`tabdeputy install`"), "{desktop}");
        // Android has nothing to install: the user pairs the add-on instead.
        let android = no_browser_hint(true);
        assert!(!android.contains("tabdeputy install"), "{android}");
        assert!(android.contains("pairing code"), "{android}");
    }

    fn args(v: &Value) -> Args {
        v.as_object().unwrap().clone()
    }

    /// An extension that resolves every tab-less call to tab 42.
    fn extension() -> Handler {
        Arc::new(|method, params| {
            let tab = params["tabId"].as_u64().unwrap_or(42);
            match method {
                "tabs_query" => json!({
                    "success": true,
                    "data": json!([{"id": 42, "active": true}, {"id": 7, "access": "not_granted"}]).to_string(),
                }),
                "select_tab" => json!({"success": true, "data": json!({"id": tab}).to_string()}),
                "tabs_create" => json!({
                    "success": true,
                    "data": json!({"id": 99, "newWindow": true}).to_string(),
                    "resolvedTabId": tab,
                }),
                "click" => json!({"success": true, "data": "Clicked", "resolvedTabId": tab}),
                "wait" => json!({"success": true, "data": "Found", "resolvedTabId": tab}),
                "snapshot" => {
                    json!({"success": true, "data": "{\"role\":\"page\"}", "resolvedTabId": tab})
                }
                "type_text" => json!({
                    "success": false, "error": "No such element", "errorCode": "target_not_found",
                    "retryable": false, "recoveryAction": "snapshot", "resolvedTabId": tab,
                }),
                _ => json!({"success": false, "error": "Unknown action"}),
            }
        })
    }

    /// A 2x2 black PNG, base64, as the extension sends a screenshot.
    fn screenshot_png() -> String {
        png_of(2, 2, &[0u8; 12])
    }

    /// A PNG of noise, which a GIF can't compress.
    fn noise_png(side: u32) -> String {
        let mut seed = 0x2545_f491_u32;
        let pixels: Vec<u8> = (0..side * side * 3)
            .map(|_| {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                seed.to_le_bytes()[0]
            })
            .collect();
        png_of(side, side, &pixels)
    }

    fn png_of(width: u32, height: u32, rgb: &[u8]) -> String {
        use base64::Engine as _;
        let mut out = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut out, width, height);
            encoder.set_color(png::ColorType::Rgb);
            let mut writer = encoder.write_header().unwrap();
            writer.write_image_data(rgb).unwrap();
        }
        base64::engine::general_purpose::STANDARD.encode(out)
    }

    /// Tools over MCP over HTTP (`local_files` off) with an extension that
    /// answers screenshots.
    fn remote_tools(dir: &std::path::Path) -> Arc<Tools> {
        remote_tools_seeing(dir, screenshot_png())
    }

    fn remote_tools_seeing(dir: &std::path::Path, image: String) -> Arc<Tools> {
        let _log = testing::fake_host(
            dir,
            1,
            "b1",
            Arc::new(move |method, params| {
                let tab = params["tabId"].as_u64().unwrap_or(42);
                match method {
                    "screenshot" => json!({
                        "success": true,
                        "data": json!({"image": image, "url": "https://app.example/"}).to_string(),
                        "resolvedTabId": tab,
                    }),
                    _ => json!({"success": false, "error": "Unknown action"}),
                }
            }),
        );
        Tools::new(Arc::new(testing::bridge(dir)), false)
    }

    fn texts(result: &CallToolResult) -> String {
        result
            .content
            .iter()
            .filter_map(|c| c.as_text().map(|t| t.text.clone()))
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn has_image(result: &CallToolResult, mime: &str) -> bool {
        result
            .content
            .iter()
            .any(|c| c.as_image().is_some_and(|i| i.mime_type == mime))
    }

    #[tokio::test]
    async fn over_http_a_screenshot_never_writes_a_file_on_the_browsers_device() {
        let dir = testing::records_dir();
        let tools = remote_tools(&dir);
        let target = dir.join("agent-chose.png");
        let result = tools
            .call("screenshot", args(&json!({"filePath": target})))
            .await;
        assert_eq!(result.is_error, Some(true), "{result:?}");
        assert!(texts(&result).contains("browser's device"), "{result:?}");
        assert!(!target.exists());

        let result = tools.call("screenshot", args(&json!({}))).await;
        assert_eq!(result.is_error, Some(false), "{result:?}");
        assert!(
            has_image(&result, "image/png"),
            "the image comes back inline"
        );
        assert!(
            result.structured_content.unwrap()["screenshot"]
                .get("path")
                .is_none()
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn over_http_a_recording_comes_back_inline_and_is_never_saved_where_asked() {
        let dir = testing::records_dir();
        let tools = remote_tools(&dir);
        let start = tools
            .call("record_gif", args(&json!({"action": "start"})))
            .await;
        assert_eq!(start.is_error, Some(false), "{start:?}");
        let target = dir.join("agent-chose.gif");
        let result = tools
            .call(
                "record_gif",
                args(&json!({"action": "stop", "filePath": target})),
            )
            .await;
        assert_eq!(result.is_error, Some(true), "{result:?}");
        assert!(texts(&result).contains("browser's device"), "{result:?}");
        assert!(!target.exists());

        let result = tools
            .call("record_gif", args(&json!({"action": "stop"})))
            .await;
        assert_eq!(result.is_error, Some(false), "{result:?}");
        assert!(has_image(&result, "image/gif"), "{result:?}");
        assert!(
            result.structured_content.unwrap()["recording"]
                .get("path")
                .is_none()
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn over_http_a_gif_too_large_to_return_is_refused_and_kept() {
        let dir = testing::records_dir();
        let tools = remote_tools_seeing(&dir, noise_png(2048));
        let start = tools
            .call("record_gif", args(&json!({"action": "start"})))
            .await;
        assert_eq!(start.is_error, Some(false), "{start:?}");
        let result = tools
            .call("record_gif", args(&json!({"action": "stop"})))
            .await;
        assert_eq!(result.is_error, Some(true), "{result:?}");
        assert!(texts(&result).contains("scale"), "{result:?}");
        assert!(!has_image(&result, "image/gif"));
        // Still recording: the frames weren't thrown away.
        let result = tools
            .call("record_gif", args(&json!({"action": "discard"})))
            .await;
        assert_eq!(result.is_error, Some(false), "{result:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn an_action_and_its_follow_ups_go_to_the_tab_it_resolved() {
        let dir = testing::records_dir();
        let log = testing::fake_host(&dir, 1, "b1", extension());
        let tools = Tools::new(Arc::new(testing::bridge(&dir)), true);
        let result = tools
            .call(
                "click",
                args(&json!({"uid": "f0e1", "waitForText": "Done", "includeSnapshot": true})),
            )
            .await;
        assert_eq!(result.is_error, Some(false));
        let structured = result.structured_content.unwrap();
        assert_eq!(structured["tabId"], "b1t42");
        assert_eq!(structured["result"], "Clicked");
        assert_eq!(structured["snapshot"], json!({"role": "page"}));
        let log = log.lock().unwrap().clone();
        let methods: Vec<&str> = log.iter().map(|(m, _)| m.as_str()).collect();
        assert_eq!(methods, ["click", "wait", "snapshot"]);
        assert_eq!(log[0].1, json!({"uid": "f0e1"}));
        assert_eq!(
            log[1].1,
            json!({"text": "Done", "timeout": 10.0, "tabId": 42})
        );
        assert_eq!(log[2].1, json!({"tabId": 42}));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_tab_named_for_its_window_is_not_reported_as_the_one_acted_on() {
        let dir = testing::records_dir();
        let _log = testing::fake_host(&dir, 1, "b1", extension());
        let tools = Tools::new(Arc::new(testing::bridge(&dir)), true);
        let result = tools
            .call(
                "tabs_create",
                args(&json!({"tabId": "b1t42", "newWindow": true})),
            )
            .await;
        assert_eq!(result.is_error, Some(false));
        let structured = result.structured_content.unwrap();
        assert_eq!(structured["tab"]["id"], "b1t99");
        assert_ne!(
            structured["tabId"], "b1t42",
            "the user's tab only chose the window"
        );
        assert!(!format!("{:?}", result.content).contains("Tab: b1t42"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn bad_arguments_send_nothing() {
        let dir = testing::records_dir();
        let log = testing::fake_host(&dir, 1, "b1", extension());
        let tools = Tools::new(Arc::new(testing::bridge(&dir)), true);
        let result = tools
            .call(
                "select_tab",
                args(&json!({"tabId": "b1t42", "bringToFront": "false"})),
            )
            .await;
        let structured = result.structured_content.unwrap();
        assert_eq!(structured["code"], "invalid_input");
        assert_eq!(structured["recoveryAction"], "fix_input");
        assert!(log.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn profiles_are_listed_and_chosen() {
        let dir = testing::records_dir();
        let b1 = testing::fake_host(&dir, 1, "b1", extension());
        let b2 = testing::fake_host(&dir, 2, "b2", extension());
        let tools = Tools::new(Arc::new(testing::bridge(&dir)), true);

        let listing = tools.call("tabs_context", Args::new()).await;
        let tabs = listing.structured_content.unwrap()["tabs"].clone();
        let ids: Vec<&str> = tabs
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["b1t42", "b1t7", "b2t42", "b2t7"]);

        // Lowest handle first, and the result says so.
        let result = tools.call("click", args(&json!({"uid": "x"}))).await;
        assert_eq!(result.structured_content.unwrap()["tabId"], "b1t42");
        assert!(format!("{:?}", result.content).contains("the lowest handle"));

        // After select_tab, the pinned tab's profile.
        let selected = tools
            .call("select_tab", args(&json!({"tabId": "b2t5"})))
            .await;
        assert_eq!(selected.structured_content.unwrap()["tab"]["id"], "b2t5");
        tools.call("click", args(&json!({"uid": "x"}))).await;
        assert_eq!(
            b1.lock()
                .unwrap()
                .iter()
                .filter(|(m, _)| m == "click")
                .count(),
            1
        );
        assert_eq!(
            b2.lock()
                .unwrap()
                .iter()
                .filter(|(m, _)| m == "click")
                .count(),
            1
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_batch_stops_at_its_first_failure() {
        let dir = testing::records_dir();
        let log = testing::fake_host(&dir, 1, "b1", extension());
        let tools = Tools::new(Arc::new(testing::bridge(&dir)), true);
        let result = tools
            .call(
                "run_steps",
                args(&json!({"steps": [
                    {"tool": "click", "arguments": {"uid": "a"}},
                    {"tool": "type_text", "arguments": {"text": "hi"}},
                    {"tool": "click", "arguments": {"uid": "b"}},
                ]})),
            )
            .await;
        assert_eq!(result.is_error, Some(true));
        let structured = result.structured_content.unwrap();
        assert_eq!(structured["completedSteps"], 1);
        assert_eq!(structured["failedStep"], 1);
        assert_eq!(structured["code"], "target_not_found");
        assert_eq!(structured["recoveryAction"], "inspect_batch_result");
        // The second step went to the tab the first one resolved.
        let log = log.lock().unwrap().clone();
        assert_eq!(log.len(), 2);
        assert_eq!(log[1].1["tabId"], 42);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn pinning_fills_only_an_absent_tab() {
        let tab = TabHandle { browser: 1, tab: 7 };
        let args = Args::new();
        assert_eq!(pinned(&args, Some(tab))["tabId"], "b1t7");
        let mut named = Args::new();
        named.insert("tabId".into(), json!("b2t3"));
        assert_eq!(pinned(&named, Some(tab))["tabId"], "b2t3");
        assert!(pinned(&args, None).get("tabId").is_none());
    }
}
