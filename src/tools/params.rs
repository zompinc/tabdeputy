//! What each tool sends the extension, validated; ported from `MCPSafari`'s
//! `ToolParameters.swift`.
//!
//! Every function here is pure: it reads the caller's arguments and returns
//! the bridge parameters, or the first thing wrong. The handlers build their
//! requests with them, and [`preflight`] calls the same ones before a handler
//! runs, so a bad argument is refused before any step of the call has acted.

use serde_json::{Map, Value, json};

use super::{
    args::{
        Args, InputError, optional_bool, optional_int, optional_number, optional_positive_int,
        optional_string, present,
    },
    catalog,
    handle::TabHandle,
};

/// Parameters sent to the extension.
pub type Params = Map<String, Value>;

/// Most characters `read_page` returns (default 100,000).
pub const MAX_PAGE_CHARS: i64 = 1_000_000;
/// Most snapshot nodes (default 2,000).
pub const MAX_SNAPSHOT_NODES: i64 = 10_000;
/// Most `read_network` entries; the buffers hold 500.
pub const MAX_NETWORK_RESULTS: i64 = 1_000;
/// Browsers clamp a window to the screen anyway; this turns a typo such as an
/// extra zero into a refusal.
pub const MAX_WINDOW_DIMENSION: i64 = 10_000;
/// Longest `wait`, in seconds.
pub const MAX_WAIT_SECONDS: f64 = 300.0;
/// Longest trace tail, in seconds.
pub const MAX_TRACE_SECONDS: f64 = 30.0;
/// Longest `read_console`/`read_network` pattern, in UTF-16 code units, which
/// is how the page-world filters count it.
pub const MAX_FILTER_PATTERN_LENGTH: usize = 200;

const ALLOWED_URL_SCHEMES: [&str; 4] = ["http", "https", "about", "file"];

/// The tools that take the post-action wait, trace and snapshot.
pub const ACTION_TOOLS: [&str; 11] = [
    "navigate",
    "click",
    "type_text",
    "form_input",
    "select_option",
    "scroll",
    "press_key",
    "hover",
    "drag",
    "upload_file",
    "drop_file",
];

/// Argument keys the server handles itself rather than forwarding.
const CONTROL_KEYS: [&str; 8] = [
    "tabId",
    "includeSnapshot",
    "waitForSelector",
    "waitForText",
    "waitTimeout",
    "trace",
    "traceDuration",
    "eventTypes",
];

fn invalid(message: impl Into<String>) -> InputError {
    InputError::new(message)
}

/// Runs every check for `tool` without sending anything: before the handler
/// of a direct call, and by `run_steps` over each step while it plans.
///
/// # Errors
///
/// The first thing wrong, including an unknown tool.
pub fn preflight(tool: &str, args: &Args) -> Result<(), InputError> {
    let def = catalog::find(tool).ok_or_else(|| invalid(format!("Unknown tool: {tool}")))?;
    TabHandle::resolve(args.get("tabId"))?;
    if ACTION_TOOLS.contains(&tool) {
        post_action_wait(args)?;
        trace_options(args)?;
        optional_bool("includeSnapshot", args)?;
    }
    match tool {
        "run_steps" => {
            trace_options(args)?;
            optional_bool("includeSnapshot", args)?;
        }
        "click" | "hover" => require_coordinate_pair(args)?,
        "handle_dialog" => require_dialog_action_for_prompt_text(args)?,
        "upload_file" | "drop_file" => super::files::check(args)?,
        "form_input" => {
            form_input_fields(args)?;
        }
        "close_tab" => {
            required_tab_handle(args, tool)?;
        }
        "select_tab" => {
            required_tab_handle(args, tool)?;
            select_tab_params(args)?;
        }
        "tabs_create" => {
            tabs_create_params(args)?;
        }
        "navigate" => {
            navigate_params(args)?;
        }
        "read_page" => {
            read_page_params(args)?;
        }
        "snapshot" => {
            snapshot_params(args)?;
        }
        "find" => {
            find_params(args)?;
        }
        "javascript_tool" => {
            javascript_params(args)?;
        }
        "read_console" => {
            read_console_params(args)?;
        }
        "read_network" => {
            read_network_params(args)?;
        }
        "resize_window" => {
            resize_window_params(args)?;
        }
        "wait" => {
            wait_request(args)?;
        }
        "record_gif" => {
            record_gif_request(args)?;
        }
        "ask_human" => {
            ask_human_request(args)?;
        }
        _ => {}
    }
    catalog::validate_against_schema(def, args)
}

/// A `record_gif` call. `filePath` stays with the server.
pub struct RecordGif<'a> {
    /// start, frame, stop or discard.
    pub action: &'a str,
    /// For start: how much each frame is shrunk.
    pub scale: f64,
    /// For stop: how long each frame shows, in milliseconds.
    pub frame_delay: f64,
}

/// # Errors
///
/// A bad `action`, `scale` or `frameDelay`.
pub fn record_gif_request(args: &Args) -> Result<RecordGif<'_>, InputError> {
    let action = optional_string("action", args)?
        .filter(|a| ["start", "frame", "stop", "discard"].contains(a))
        .ok_or_else(|| invalid("action must be start, frame, stop or discard"))?;
    let scale = optional_number("scale", args)?.unwrap_or(0.5);
    if !(0.1..=1.0).contains(&scale) {
        return Err(invalid("scale must be between 0.1 and 1"));
    }
    let frame_delay = optional_number("frameDelay", args)?.unwrap_or(1000.0);
    if !(20.0..=60_000.0).contains(&frame_delay) {
        return Err(invalid(
            "frameDelay must be between 20 and 60000 milliseconds",
        ));
    }
    Ok(RecordGif {
        action,
        scale,
        frame_delay,
    })
}

/// An `ask_human` call.
pub struct AskHuman<'a> {
    /// start, wait or cancel.
    pub action: &'a str,
    /// For start: what the person is asked to do.
    pub reason: &'a str,
    /// For start: how long the link works, in minutes.
    pub minutes: f64,
    /// For wait: how long to wait this time, in seconds.
    pub wait_seconds: f64,
}

/// # Errors
///
/// A bad `action`, `reason`, `minutes` or `waitSeconds`, or start without a
/// reason.
pub fn ask_human_request(args: &Args) -> Result<AskHuman<'_>, InputError> {
    let action = optional_string("action", args)?
        .filter(|a| ["start", "wait", "cancel"].contains(a))
        .ok_or_else(|| invalid("action must be start, wait or cancel"))?;
    let reason = optional_string("reason", args)?.unwrap_or_default().trim();
    if action == "start" && reason.is_empty() {
        return Err(invalid(
            "start needs a reason: what the person should do, such as \"Tick I'm not a robot\"",
        ));
    }
    if reason.chars().count() > 300 {
        return Err(invalid("reason must be at most 300 characters"));
    }
    let minutes = optional_number("minutes", args)?.unwrap_or(10.0);
    if !(1.0..=60.0).contains(&minutes) {
        return Err(invalid("minutes must be between 1 and 60"));
    }
    let wait_seconds = optional_number("waitSeconds", args)?.unwrap_or(120.0);
    if !(1.0..=600.0).contains(&wait_seconds) {
        return Err(invalid("waitSeconds must be between 1 and 600"));
    }
    Ok(AskHuman {
        action,
        reason,
        minutes,
        wait_seconds,
    })
}

/// `close_tab` and `select_tab` act on one named tab and have no default.
///
/// # Errors
///
/// When `tabId` is absent or not a handle.
pub fn required_tab_handle(args: &Args, tool: &str) -> Result<TabHandle, InputError> {
    TabHandle::resolve(args.get("tabId"))?.ok_or_else(|| {
        invalid(format!(
            "{tool} requires tabId, a handle from tabs_context such as b1t42"
        ))
    })
}

/// A viewport point is two numbers. With one, the extension falls back to the
/// element arguments, and the point the caller gave is lost.
fn require_coordinate_pair(args: &Args) -> Result<(), InputError> {
    let x = optional_number("x", args)?;
    let y = optional_number("y", args)?;
    if x.is_some() == y.is_some() {
        Ok(())
    } else {
        Err(invalid(
            "x and y must be given together: a viewport point needs both",
        ))
    }
}

/// Without `action`, `handle_dialog` only reads, so a `promptText` would be
/// dropped and the prompt answered natively.
fn require_dialog_action_for_prompt_text(args: &Args) -> Result<(), InputError> {
    if optional_string("promptText", args)?.is_some() && optional_string("action", args)?.is_none()
    {
        return Err(invalid(
            "promptText is what an armed prompt is answered with, so it needs action: accept. \
             Without action the call only reads.",
        ));
    }
    Ok(())
}

/// The selector-to-text map `form_input` fills. Numbers and booleans are
/// entered as their text. The object may also arrive as JSON text.
///
/// # Errors
///
/// When `fields` is missing, empty, or holds anything but strings, numbers
/// and booleans.
pub fn form_input_fields(args: &Args) -> Result<Map<String, Value>, InputError> {
    let empty = || invalid("fields must contain at least one CSS selector and value");
    let raw = present("fields", args).ok_or_else(empty)?;
    let parsed;
    let object = match raw {
        Value::Object(fields) => fields,
        Value::String(text) => {
            parsed = serde_json::from_str::<Value>(text).ok();
            parsed.as_ref().and_then(Value::as_object).ok_or_else(|| {
                invalid("fields must be an object mapping CSS selectors to values")
            })?
        }
        _ => {
            return Err(invalid(
                "fields must be an object mapping CSS selectors to values",
            ));
        }
    };
    if object.is_empty() {
        return Err(empty());
    }
    object
        .iter()
        .map(|(selector, value)| {
            let text = match value {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                Value::Bool(b) => b.to_string(),
                _ => {
                    return Err(invalid(format!(
                        "fields[\"{selector}\"] must be a string, number or boolean"
                    )));
                }
            };
            Ok((selector.clone(), Value::String(text)))
        })
        .collect()
}

/// # Errors
///
/// A bad `url` or `newWindow`.
pub fn tabs_create_params(args: &Args) -> Result<Params, InputError> {
    let mut params = Params::new();
    if let Some(url) = optional_string("url", args)? {
        params.insert("url".into(), validated_navigation_url(url)?.into());
    }
    // Sent only when asked for.
    if optional_bool("newWindow", args)? == Some(true) {
        params.insert("newWindow".into(), true.into());
    }
    Ok(params)
}

/// # Errors
///
/// A non-boolean `bringToFront`.
pub fn select_tab_params(args: &Args) -> Result<Params, InputError> {
    let mut params = Params::new();
    if let Some(front) = optional_bool("bringToFront", args)? {
        params.insert("bringToFront".into(), front.into());
    }
    Ok(params)
}

/// # Errors
///
/// A bad `url` or `action`.
pub fn navigate_params(args: &Args) -> Result<Params, InputError> {
    let mut params = Params::new();
    if let Some(url) = optional_string("url", args)? {
        params.insert("url".into(), validated_navigation_url(url)?.into());
    }
    if let Some(action) = optional_string("action", args)? {
        if !["goto", "back", "forward", "reload"].contains(&action) {
            return Err(invalid(format!(
                "Invalid navigation action: {action}. Use goto, back, forward, or reload."
            )));
        }
        params.insert("action".into(), action.into());
    }
    Ok(params)
}

/// # Errors
///
/// A bad `format`, `maxChars` or `maxNodes`.
pub fn read_page_params(args: &Args) -> Result<Params, InputError> {
    let mut params = Params::new();
    if let Some(format) = optional_string("format", args)? {
        if !["text", "html", "snapshot"].contains(&format) {
            return Err(invalid(format!(
                "Invalid page format: {format}. Use text, html, or snapshot."
            )));
        }
        params.insert("format".into(), format.into());
    }
    if let Some(n) = optional_positive_int("maxChars", args, MAX_PAGE_CHARS)? {
        params.insert("maxChars".into(), n.into());
    }
    if let Some(n) = optional_positive_int("maxNodes", args, MAX_SNAPSHOT_NODES)? {
        params.insert("maxNodes".into(), n.into());
    }
    Ok(params)
}

/// # Errors
///
/// A bad `maxNodes`.
pub fn snapshot_params(args: &Args) -> Result<Params, InputError> {
    let mut params = Params::new();
    if let Some(n) = optional_positive_int("maxNodes", args, MAX_SNAPSHOT_NODES)? {
        params.insert("maxNodes".into(), n.into());
    }
    Ok(params)
}

fn strings(args: &Args, keys: &[&str]) -> Result<Params, InputError> {
    let mut params = Params::new();
    for key in keys {
        if let Some(value) = optional_string(key, args)? {
            params.insert((*key).into(), value.into());
        }
    }
    Ok(params)
}

/// # Errors
///
/// A non-string `selector`, `text` or `role`.
pub fn find_params(args: &Args) -> Result<Params, InputError> {
    strings(args, &["selector", "text", "role"])
}

/// # Errors
///
/// A non-string `code`.
pub fn javascript_params(args: &Args) -> Result<Params, InputError> {
    strings(args, &["code"])
}

/// # Errors
///
/// A bad `uid`, `selector`, `padding` or `scale`. `filePath` and `inline`
/// stay with the server.
pub fn screenshot_params(args: &Args) -> Result<Params, InputError> {
    let mut params = strings(args, &["uid", "selector"])?;
    let padding = optional_number("padding", args)?.unwrap_or(16.0);
    if !(0.0..=200.0).contains(&padding) {
        return Err(invalid("padding must be between 0 and 200"));
    }
    params.insert("padding".into(), json!(padding));
    if let Some(scale) = optional_number("scale", args)? {
        if !(0.1..=1.0).contains(&scale) {
            return Err(invalid("scale must be between 0.1 and 1"));
        }
        params.insert("scale".into(), json!(scale));
    }
    Ok(params)
}

/// # Errors
///
/// A bad `level`, `clear` or `pattern`.
pub fn read_console_params(args: &Args) -> Result<Params, InputError> {
    let mut params = Params::new();
    debugger_flag(args, &mut params)?;
    if let Some(level) = optional_string("level", args)? {
        if !["all", "log", "warn", "error", "info", "debug"].contains(&level) {
            return Err(invalid(format!(
                "Invalid console level: {level}. Use all, log, warn, error, info, or debug."
            )));
        }
        params.insert("level".into(), level.into());
    }
    if let Some(clear) = optional_bool("clear", args)? {
        params.insert("clear".into(), clear.into());
    }
    if let Some(pattern) = optional_string("pattern", args)? {
        params.insert(
            "pattern".into(),
            validated_filter_pattern(pattern, "pattern")?.into(),
        );
    }
    Ok(params)
}

/// # Errors
///
/// A bad `type`, `urlPattern`, `status`, `maxResults`, `clear` or `debugger`.
pub fn read_network_params(args: &Args) -> Result<Params, InputError> {
    let mut params = Params::new();
    let debugger = debugger_flag(args, &mut params)?;
    if let Some(kind) = optional_string("type", args)? {
        let types: &[&str] = if debugger {
            &DEBUGGER_NETWORK_TYPES
        } else {
            &["all", "xhr", "fetch", "resource"]
        };
        if !types.contains(&kind) {
            let more = if debugger {
                ""
            } else {
                " Other resource types need debugger: true."
            };
            return Err(invalid(format!(
                "Invalid network type: {kind}. Use {}.{more}",
                types.join(", ")
            )));
        }
        params.insert("type".into(), kind.into());
    }
    if let Some(pattern) = optional_string("urlPattern", args)? {
        params.insert(
            "urlPattern".into(),
            validated_filter_pattern(pattern, "urlPattern")?.into(),
        );
    }
    if let Some(status) = optional_int("status", args)? {
        if !(0..=599).contains(&status) {
            return Err(invalid(format!(
                "Invalid status: {status}. Use an HTTP status code (0-599; 0 means network error)."
            )));
        }
        params.insert("status".into(), status.into());
    }
    if let Some(n) = optional_positive_int("maxResults", args, MAX_NETWORK_RESULTS)? {
        params.insert("maxResults".into(), n.into());
    }
    if let Some(clear) = optional_bool("clear", args)? {
        params.insert("clear".into(), clear.into());
    }
    Ok(params)
}

/// The resource types the debugger reports, in lower case, plus `all` and
/// `resource` (everything but XHR and fetch).
pub const DEBUGGER_NETWORK_TYPES: [&str; 15] = [
    "all",
    "resource",
    "document",
    "xhr",
    "fetch",
    "script",
    "stylesheet",
    "image",
    "font",
    "media",
    "websocket",
    "eventsource",
    "manifest",
    "ping",
    "other",
];

/// Copies `debugger` into `params` and says whether it is on.
fn debugger_flag(args: &Args, params: &mut Params) -> Result<bool, InputError> {
    let on = optional_bool("debugger", args)?.unwrap_or(false);
    if on {
        params.insert("debugger".into(), true.into());
    }
    Ok(on)
}

/// # Errors
///
/// A missing or out-of-range `width` or `height`.
pub fn resize_window_params(args: &Args) -> Result<Params, InputError> {
    let mut params = Params::new();
    for key in ["width", "height"] {
        let size = optional_int(key, args)?.ok_or_else(|| {
            invalid(format!(
                "{key} is required: a positive integer of at most {MAX_WINDOW_DIMENSION}"
            ))
        })?;
        if !(1..=MAX_WINDOW_DIMENSION).contains(&size) {
            return Err(invalid(format!(
                "Invalid {key}: {size}. Use a positive integer of at most {MAX_WINDOW_DIMENSION}."
            )));
        }
        params.insert(key.into(), size.into());
    }
    Ok(params)
}

/// The caller's arguments forwarded verbatim to an interaction, minus the
/// ones the server handles itself. Only scalars are forwarded.
pub fn interaction_params(args: &Args) -> Params {
    args.iter()
        .filter(|(k, v)| {
            !CONTROL_KEYS.contains(&k.as_str())
                && matches!(v, Value::String(_) | Value::Number(_) | Value::Bool(_))
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

/// The wait to run after an action.
#[derive(Debug, Clone, PartialEq)]
pub struct PostActionWait {
    /// CSS selector to wait for.
    pub selector: Option<String>,
    /// Visible text to wait for.
    pub text: Option<String>,
    /// Seconds.
    pub timeout: f64,
}

impl PostActionWait {
    /// The `wait` request parameters, with the timeout cut to `remaining`.
    pub fn params(&self, remaining: f64) -> (Params, f64) {
        let timeout = self.timeout.min(remaining);
        let mut params = Params::new();
        if let Some(s) = &self.selector {
            params.insert("selector".into(), s.clone().into());
        }
        if let Some(t) = &self.text {
            params.insert("text".into(), t.clone().into());
        }
        params.insert("timeout".into(), json!(timeout));
        (params, timeout)
    }
}

/// The wait to run after an action, or `None` when none was asked for. Read
/// before the action is sent, so a bad one never follows an action that ran.
///
/// # Errors
///
/// Wrong types or empty strings.
pub fn post_action_wait(args: &Args) -> Result<Option<PostActionWait>, InputError> {
    let selector = optional_string("waitForSelector", args)?;
    let text = optional_string("waitForText", args)?;
    let timeout = optional_number("waitTimeout", args)?;
    if selector == Some("") {
        return Err(invalid("waitForSelector must not be empty"));
    }
    if text == Some("") {
        return Err(invalid("waitForText must not be empty"));
    }
    if selector.is_none() && text.is_none() {
        return Ok(None);
    }
    Ok(Some(PostActionWait {
        selector: selector.map(str::to_owned),
        text: text.map(str::to_owned),
        timeout: capped_wait_timeout(timeout),
    }))
}

/// The trace to capture around an action.
#[derive(Debug, Clone, PartialEq)]
pub struct TraceOptions {
    /// Event types to capture; `None` captures all.
    pub event_types: Option<Vec<String>>,
    /// Seconds to keep capturing after the action.
    pub duration: f64,
}

/// The trace to capture, or `None` when `trace` is not set. Read before
/// anything is sent, so a bad option cannot leave a trace running.
///
/// # Errors
///
/// Wrong types, or an empty event type.
pub fn trace_options(args: &Args) -> Result<Option<TraceOptions>, InputError> {
    let enabled = optional_bool("trace", args)?;
    let duration = optional_number("traceDuration", args)?;
    let event_types = present("eventTypes", args)
        .map(|value| {
            value
                .as_array()
                .and_then(|items| {
                    items
                        .iter()
                        .map(|i| i.as_str().filter(|s| !s.is_empty()).map(str::to_owned))
                        .collect::<Option<Vec<_>>>()
                })
                .ok_or_else(|| invalid("eventTypes must be an array of non-empty strings"))
        })
        .transpose()?;
    if enabled != Some(true) {
        return Ok(None);
    }
    Ok(Some(TraceOptions {
        event_types,
        duration: duration.unwrap_or(2.0).clamp(0.0, MAX_TRACE_SECONDS),
    }))
}

/// The two things `wait` can do.
#[derive(Debug, Clone, PartialEq)]
pub enum WaitRequest {
    /// Sleep, on the server.
    Duration(f64),
    /// Poll the page for a selector or text.
    Condition {
        /// CSS selector.
        selector: Option<String>,
        /// Visible text.
        text: Option<String>,
        /// Seconds.
        timeout: f64,
    },
}

/// # Errors
///
/// Wrong types.
pub fn wait_request(args: &Args) -> Result<WaitRequest, InputError> {
    let seconds = optional_number("seconds", args)?;
    let selector = optional_string("selector", args)?;
    let text = optional_string("text", args)?;
    let timeout = optional_number("timeout", args)?;
    if let (Some(seconds), None, None) = (seconds, selector, text) {
        return Ok(WaitRequest::Duration(seconds.clamp(0.0, MAX_WAIT_SECONDS)));
    }
    Ok(WaitRequest::Condition {
        selector: selector.map(str::to_owned),
        text: text.map(str::to_owned),
        timeout: capped_wait_timeout(timeout),
    })
}

/// A wait timeout between 0.1 s and [`MAX_WAIT_SECONDS`], 10 s by default.
pub fn capped_wait_timeout(value: Option<f64>) -> f64 {
    value.unwrap_or(10.0).clamp(0.1, MAX_WAIT_SECONDS)
}

/// The URL a tool may send the browser to, as the browser will read it.
///
/// The scheme is judged on the string a browser parses: browsers drop
/// leading and trailing control characters and spaces and delete every tab
/// and newline before they look for the scheme, so `" javascript:x"` and
/// `"jav\tascript:x"` are `javascript:` URLs. Judging the normalized string,
/// and sending it, means the scheme that was checked is the one that runs.
///
/// # Errors
///
/// A relative URL or a scheme other than http, https, about and file.
pub fn validated_navigation_url(url: &str) -> Result<String, InputError> {
    let normalized: String = url
        .trim_matches(|c: char| c <= ' ')
        .chars()
        .filter(|c| !matches!(c, '\t' | '\n' | '\r'))
        .collect();
    match url_scheme(&normalized) {
        Some(scheme) if ALLOWED_URL_SCHEMES.contains(&scheme.to_ascii_lowercase().as_str()) => {
            Ok(normalized)
        }
        _ => Err(invalid(
            "Invalid URL or disallowed scheme. Only http, https, about, and file are allowed.",
        )),
    }
}

/// The scheme of an absolute URL: an ASCII letter, then letters, digits,
/// `+`, `-` or `.`, then `:`.
fn url_scheme(url: &str) -> Option<&str> {
    let end = url.find(':')?;
    let scheme = &url[..end];
    let mut chars = scheme.chars();
    let first = chars.next()?;
    (first.is_ascii_alphabetic()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.')))
    .then_some(scheme)
}

/// A regex for `read_console` and `read_network`, held to the bounded subset
/// the page-world filters enforce: at most 200 UTF-16 code units, none of
/// `( ) * + ? { }` outside an escape, and no backreference. Those are the
/// constructs that let matching work grow faster than pattern times input.
/// The server is the gate because a page can replace the page-side check.
///
/// # Errors
///
/// Too long, outside the subset, or not a regex (an unclosed class or a
/// trailing backslash).
pub fn validated_filter_pattern<'a>(pattern: &'a str, name: &str) -> Result<&'a str, InputError> {
    let units: Vec<u16> = pattern.encode_utf16().collect();
    if units.len() > MAX_FILTER_PATTERN_LENGTH {
        return Err(invalid(format!(
            "{name} is too long: {} UTF-16 code units, max {MAX_FILTER_PATTERN_LENGTH}",
            units.len()
        )));
    }
    if !is_bounded_filter_subset(&units) {
        return Err(invalid(format!(
            "Unsupported {name}: use literals, dots, anchors, character classes, or \
             alternation; no repetition, groups, or backreferences."
        )));
    }
    if !is_well_formed(pattern) {
        return Err(invalid(format!("Invalid regex {name}: {pattern}")));
    }
    Ok(pattern)
}

/// The same two tests the page-world filters make, in the same order.
fn is_bounded_filter_subset(units: &[u16]) -> bool {
    const BACKSLASH: u16 = b'\\' as u16;
    let is_backreference =
        |u: u16| (u16::from(b'1')..=u16::from(b'9')).contains(&u) || u == u16::from(b'k');
    if units
        .windows(2)
        .any(|w| w[0] == BACKSLASH && is_backreference(w[1]))
    {
        return false;
    }
    let line_terminators = [0x0A, 0x0D, 0x2028, 0x2029];
    let forbidden = "()*+?{}".encode_utf16().collect::<Vec<_>>();
    let mut i = 0;
    while i < units.len() {
        if units[i] == BACKSLASH && i + 1 < units.len() && !line_terminators.contains(&units[i + 1])
        {
            i += 2;
            continue;
        }
        if forbidden.contains(&units[i]) {
            return false;
        }
        i += 1;
    }
    true
}

/// What is left to make the subset a valid regex: every `[` closed and no
/// lone trailing backslash. (Upstream compiles it with `NSRegularExpression`.)
fn is_well_formed(pattern: &str) -> bool {
    let mut in_class = false;
    let mut chars = pattern.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' if chars.next().is_none() => return false,
            '[' => in_class = true,
            ']' => in_class = false,
            _ => {}
        }
    }
    !in_class
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(v: &Value) -> Args {
        v.as_object().unwrap().clone()
    }

    fn refused(tool: &str, v: &Value) -> String {
        preflight(tool, &args(v)).unwrap_err().0
    }

    #[test]
    fn preflight_refuses_wrong_types_before_anything_runs() {
        assert_eq!(
            refused(
                "select_tab",
                &json!({"tabId": "b1t2", "bringToFront": "false"})
            ),
            "bringToFront must be a boolean"
        );
        assert_eq!(
            refused("read_console", &json!({"pattern": 5})),
            "pattern must be a string"
        );
        assert_eq!(
            refused("read_network", &json!({"status": "500"})),
            "status must be an integer"
        );
        assert!(refused("click", &json!({"tabId": 42})).contains("not a number"));
        assert!(refused("click", &json!({"x": 1})).contains("together"));
        assert!(refused("handle_dialog", &json!({"promptText": "y"})).contains("action"));
        assert!(refused("close_tab", &json!({})).contains("requires tabId"));
        assert!(refused("click", &json!({"waitForSelector": ""})).contains("empty"));
        assert!(
            refused("click", &json!({"trace": true, "eventTypes": [""]})).contains("eventTypes")
        );
        assert!(refused("nope", &json!({})).contains("Unknown tool"));
    }

    #[test]
    fn preflight_accepts_good_calls() {
        for (tool, v) in [
            (
                "click",
                json!({"uid": "f0e1", "includeSnapshot": true, "waitForText": "Done"}),
            ),
            (
                "navigate",
                json!({"url": "https://example.com", "tabId": "b1t42"}),
            ),
            ("form_input", json!({"fields": "{\"#a\": 1}"})),
            ("resize_window", json!({"width": 800.0, "height": 600})),
            ("wait", json!({"seconds": 1})),
        ] {
            assert_eq!(preflight(tool, &args(&v)), Ok(()), "{tool}");
        }
    }

    #[test]
    fn clamps_caps_and_timeouts() {
        let p =
            read_page_params(&args(&json!({"maxChars": 9_999_999, "maxNodes": 50_000}))).unwrap();
        assert_eq!(p["maxChars"], MAX_PAGE_CHARS);
        assert_eq!(p["maxNodes"], MAX_SNAPSHOT_NODES);
        let p = read_network_params(&args(&json!({"maxResults": 5000}))).unwrap();
        assert_eq!(p["maxResults"], MAX_NETWORK_RESULTS);
        assert_eq!(
            wait_request(&args(&json!({"seconds": 1000}))).unwrap(),
            WaitRequest::Duration(MAX_WAIT_SECONDS)
        );
        assert_eq!(capped_wait_timeout(Some(0.0)), 0.1);
        assert_eq!(capped_wait_timeout(None), 10.0);
        let t = trace_options(&args(&json!({"trace": true, "traceDuration": 99}))).unwrap();
        assert_eq!(t.unwrap().duration, MAX_TRACE_SECONDS);
        assert!(resize_window_params(&args(&json!({"width": 100_000, "height": 1}))).is_err());
        assert!(read_network_params(&args(&json!({"status": 600}))).is_err());
    }

    #[test]
    fn debugger_reads_widen_the_network_types() {
        assert!(read_network_params(&args(&json!({"type": "image"}))).is_err());
        let p = read_network_params(&args(&json!({"type": "image", "debugger": true}))).unwrap();
        assert_eq!(p["type"], "image");
        assert_eq!(p["debugger"], true);
        assert!(read_network_params(&args(&json!({"debugger": "yes"}))).is_err());
        let p = read_console_params(&args(&json!({"debugger": false}))).unwrap();
        assert!(!p.contains_key("debugger"));
    }

    #[test]
    fn normalizes_urls_before_judging_the_scheme() {
        assert_eq!(
            validated_navigation_url("  https://example.com/\n").unwrap(),
            "https://example.com/"
        );
        for bad in [
            "javascript:alert(1)",
            " javascript:alert(1)",
            "jav\tascript:alert(1)",
            "//example.com",
            "data:text/html,x",
            "chrome://settings",
        ] {
            assert!(validated_navigation_url(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn filter_patterns_stay_in_the_bounded_subset() {
        assert!(validated_filter_pattern("^error|warn$", "p").is_ok());
        assert!(validated_filter_pattern(r"a\.b[0-9]", "p").is_ok());
        assert!(validated_filter_pattern(r"\(literal\)", "p").is_ok());
        for bad in ["a+", "(a)", "a{2}", r"\1", "[abc", "a\\", &"x".repeat(201)] {
            assert!(validated_filter_pattern(bad, "p").is_err(), "{bad}");
        }
    }

    #[test]
    fn form_fields_become_text() {
        let f =
            form_input_fields(&args(&json!({"fields": {"#n": 5, "#c": true, "#s": "x"}}))).unwrap();
        assert_eq!(
            Value::Object(f),
            json!({"#n": "5", "#c": "true", "#s": "x"})
        );
        assert!(form_input_fields(&args(&json!({"fields": {}}))).is_err());
        assert!(form_input_fields(&args(&json!({"fields": "not json"}))).is_err());
    }

    #[test]
    fn interaction_params_drop_control_keys() {
        let p = interaction_params(&args(&json!({
            "uid": "f0e1", "tabId": "b1t2", "includeSnapshot": true,
            "waitForText": "x", "trace": true, "force": true,
        })));
        assert_eq!(Value::Object(p), json!({"uid": "f0e1", "force": true}));
    }
}
