//! `ask_human`: hands one tab to the user for what an agent may not or cannot
//! do itself, such as "I'm not a robot". While the hand-off lasts, tabdeputy
//! serves a one-time page that shows the tab and turns the user's taps and
//! typing into trusted input there, so the user can do it from a phone,
//! away from the computer.
//!
//! The page is served on [`PORT`], reachable like MCP over HTTP only over
//! loopback or a VPN, whose traffic is encrypted. A phone's browser can't send
//! a token header, so the link carries a one-time 120-bit code instead, and
//! the listener closes when the hand-off ends or expires. Input goes through
//! the same tools an agent calls (`click`, `scroll`, `type_text`,
//! `press_key`, with `trusted`), so site grants and the options still apply.
//!
//! With a relay set, the same requests also come through it, encrypted end to
//! end, so the phone needs no route to this computer ([`relay`]).

use std::{
    convert::Infallible,
    net::Ipv6Addr,
    sync::{Arc, Weak},
    time::Duration,
};

use bytes::Bytes;
use http::{Method, Request, Response, StatusCode, header};
use http_body_util::{BodyExt, Full, Limited, combinators::BoxBody};
use hyper::{body::Incoming, server::conn::http1, service::service_fn};
use hyper_util::rt::TokioIo;
use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::{Map, Value, json};
use tokio::{net::TcpListener, sync::watch, time::Instant};

use crate::{bridge::ToolError, mcp_http, serve};

use super::{
    CallCtx, Tools,
    args::Args,
    handle::TabHandle,
    lock,
    params::{self, Params},
    result::{input_failure, success, text},
};

mod relay;

/// The port the hand-off page is served on.
pub const PORT: u16 = 47392;

/// The page, with the script that shows the tab and sends input.
const PAGE: &str = include_str!("handoff.html");

/// How much a frame is shrunk unless the page asks otherwise.
const DEFAULT_SCALE: f64 = 0.5;

/// The largest request body the page sends: a line of text to type.
const MAX_BODY: usize = 16 * 1024;

type Reply = Response<BoxBody<Bytes, Infallible>>;

/// Where a hand-off stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Waiting,
    Done,
    NotNow,
    Expired,
    /// The agent took the tab back.
    Cancelled,
}

/// A hand-off in progress: its page is served until it ends.
/// A screenshot's parameters for the page. The user is away, so a minimized
/// window is put back to be shown.
fn frame_params(scale: f64) -> Params {
    Params::from_iter([
        ("scale".to_owned(), json!(scale)),
        ("restoreWindow".to_owned(), json!(true)),
    ])
}

pub struct Handoff {
    tab: TabHandle,
    status: watch::Receiver<Status>,
    shared: Arc<Shared>,
}

// Cancelled, or replaced: the page says so, and is served a moment longer
// for it to hear (`serve_page`).
impl Drop for Handoff {
    fn drop(&mut self) {
        self.shared.status.send_if_modified(|s| {
            let waiting = *s == Status::Waiting;
            if waiting {
                *s = Status::Cancelled;
            }
            waiting
        });
    }
}

/// What the page's requests need.
struct Shared {
    tools: Weak<Tools>,
    tab: TabHandle,
    reason: String,
    code: String,
    status: watch::Sender<Status>,
    /// The tab's address, as of the last frame.
    url: watch::Sender<String>,
}

impl Shared {
    /// Notes the tab's address in a frame, waking `wait` if it changed.
    fn saw(&self, frame: &Value) {
        if let Some(url) = frame_url(Some(frame)) {
            self.url.send_if_modified(|u| {
                let moved = *u != url;
                if moved {
                    *u = url;
                }
                moved
            });
        }
    }
}

impl Tools {
    /// `ask_human`: starts a hand-off, waits for the user to finish it, or
    /// cancels it.
    pub(super) async fn ask_human(
        &self,
        ctx: &CallCtx,
        args: &Args,
    ) -> Result<CallToolResult, ToolError> {
        let request = params::ask_human_request(args).map_err(|e| input_failure(&e))?;
        match request.action {
            "start" => {
                self.start_handoff(ctx, args, request.reason, request.minutes)
                    .await
            }
            "wait" => self.wait_for_handoff(request.wait_seconds).await,
            _ => {
                let ended = lock(&self.handoff).take();
                Ok(success(
                    vec![text(match ended {
                        Some(h) => format!(
                            "Cancelled the hand-off of {}; its link no longer works.",
                            h.tab
                        ),
                        None => "No hand-off was in progress.".to_owned(),
                    })],
                    Map::new(),
                ))
            }
        }
    }

    async fn start_handoff(
        &self,
        ctx: &CallCtx,
        args: &Args,
        reason: &str,
        minutes: f64,
    ) -> Result<CallToolResult, ToolError> {
        if let Some(h) = lock(&self.handoff).as_ref()
            && *h.status.borrow() == Status::Waiting
        {
            return Err(ToolError::new(
                "handoff_on",
                format!(
                    "{} is already handed to the user: wait for it, or cancel it.",
                    h.tab
                ),
                "fix_input",
            ));
        }
        // A first frame resolves the tab and checks it can be shown.
        let params = frame_params(DEFAULT_SCALE);
        let first = self.send(ctx, "screenshot", args, params, None).await?;
        let url = frame_url(super::handlers::parse_json(first.reply.data.as_ref()).as_ref());
        let tab = first.tab.ok_or_else(|| {
            ToolError::new("malformed_response", "The browser named no tab.", "retry")
        })?;

        let code = serve::generate_code()
            .map_err(|e| ToolError::new("handoff_failed", format!("{e:#}"), "inspect_error"))?;
        let listener = TcpListener::bind(("0.0.0.0", PORT)).await.map_err(|e| {
            ToolError::new(
                "handoff_port_busy",
                format!("Port {PORT} is taken ({e}); another tabdeputy may be handing a tab over."),
                "retry",
            )
        })?;
        let listener6 = TcpListener::bind((Ipv6Addr::LOCALHOST, PORT)).await.ok();
        let (status, receiver) = watch::channel(Status::Waiting);
        let shared = Arc::new(Shared {
            tools: self.me.clone(),
            tab,
            reason: reason.to_owned(),
            code: serve::normalize(&code),
            status,
            url: watch::Sender::new(url.unwrap_or_default()),
        });
        let deadline = Instant::now() + Duration::from_secs_f64(minutes * 60.0);
        tokio::spawn(serve_page(
            listener,
            listener6,
            Arc::clone(&shared),
            deadline,
        ));
        // Through the relay, the phone needs no route to this computer.
        let relayed = match relay::Relay::configured() {
            Some(relay) => {
                let keys = relay::Keys::generate().map_err(|e| {
                    ToolError::new("handoff_failed", format!("{e:#}"), "inspect_error")
                })?;
                let link = keys.link(&relay);
                tokio::spawn(relay::serve(Arc::clone(&shared), relay, keys, deadline));
                Some(link)
            }
            None => None,
        };
        *lock(&self.handoff) = Some(Handoff {
            tab,
            status: receiver,
            shared,
        });

        let path = format!("/h/{code}");
        let urls: Vec<String> = mcp_http::agent_addresses(false)
            .iter()
            .map(|ip| format!("http://{ip}:{PORT}{path}"))
            .collect();
        let local = format!("http://127.0.0.1:{PORT}{path}");
        let minutes = minutes.round();
        let message = start_message(tab, minutes, relayed.as_deref(), &urls, &local);
        let mut all: Vec<String> = relayed.into_iter().collect();
        all.extend(urls);
        all.push(local);
        Ok(success(
            vec![text(message)],
            Map::from_iter([(
                "handoff".to_owned(),
                json!({"tabId": tab.to_string(), "urls": all, "minutes": minutes}),
            )]),
        ))
    }

    async fn wait_for_handoff(&self, seconds: f64) -> Result<CallToolResult, ToolError> {
        let Some((tab, mut status, mut url)) = lock(&self.handoff)
            .as_ref()
            .map(|h| (h.tab, h.status.clone(), h.shared.url.subscribe()))
        else {
            return Err(ToolError::new(
                "no_handoff",
                "No hand-off is in progress: start one with action start.",
                "fix_input",
            ));
        };
        // Wakes when the status changes, the hand-off is dropped, or the tab
        // goes to another address: the user may have finished the step
        // without saying so, as after a CAPTCHA or a sign-in.
        url.mark_unchanged();
        let moved = tokio::time::timeout(Duration::from_secs_f64(seconds), async {
            tokio::select! {
                _ = status.wait_for(|s| *s != Status::Waiting) => false,
                changed = url.changed() => changed.is_ok(),
            }
        })
        .await
        .unwrap_or(false);
        let now = *status.borrow();
        let (word, message) = match now {
            Status::Waiting if moved => (
                "navigated",
                format!(
                    "{tab} went to {} while the user has it. Look at the page: if the step is \
                     done, cancel the hand-off to take the tab back; if not, wait again.",
                    *url.borrow()
                ),
            ),
            Status::Waiting => (
                "waiting",
                format!("The user hasn't finished with {tab} yet: wait again, or cancel."),
            ),
            Status::Done => (
                "done",
                format!("The user is done with {tab}. Look at the page again before going on."),
            ),
            Status::NotNow => (
                "not_now",
                format!("The user said not now to {tab}: don't hand it over again for this step."),
            ),
            Status::Expired => (
                "expired",
                format!("The hand-off of {tab} expired before the user finished."),
            ),
            Status::Cancelled => ("cancelled", format!("The hand-off of {tab} was cancelled.")),
        };
        if now != Status::Waiting {
            lock(&self.handoff).take();
        }
        Ok(success(
            vec![text(message)],
            Map::from_iter([(
                "handoff".to_owned(),
                json!({"tabId": tab.to_string(), "status": word}),
            )]),
        ))
    }

    /// The tab as the page shows it: the screenshot reply, with the image
    /// and the viewport in CSS pixels.
    async fn handoff_frame(&self, tab: TabHandle, scale: f64) -> Result<Value, ToolError> {
        let args = Args::from_iter([("tabId".to_owned(), json!(tab.to_string()))]);
        let params = frame_params(scale);
        let sent = self
            .send(&CallCtx::default(), "screenshot", &args, params, None)
            .await?;
        super::handlers::parse_json(sent.reply.data.as_ref())
            .filter(|d| d.get("image").is_some_and(Value::is_string))
            .ok_or_else(|| {
                ToolError::new("malformed_response", "The browser sent no image.", "retry")
            })
    }

    /// The text field that has the cursor in the tab, for the page to mirror
    /// in a text box of its own: `{"field": null}`, or its value, kind
    /// ("text" or "password"), whether it takes several lines and its
    /// placeholder. A secret's value is never read (the extension withholds
    /// it, and a password's is dropped here too): the link goes to the agent,
    /// so the agent can fetch whatever the page can.
    async fn handoff_field(&self, tab: TabHandle) -> Result<Value, ToolError> {
        let args = Args::from_iter([("tabId".to_owned(), json!(tab.to_string()))]);
        let sent = self
            .send(
                &CallCtx::default(),
                "focused_field",
                &args,
                Params::new(),
                None,
            )
            .await?;
        let field = super::handlers::parse_json(sent.reply.data.as_ref())
            .and_then(|d| d.get("field").cloned());
        Ok(json!({ "field": field.map_or(Value::Null, for_page) }))
    }
}

/// What `start` tells the agent: which link to send the user, and how far it
/// reaches.
fn start_message(
    tab: TabHandle,
    minutes: f64,
    relayed: Option<&str>,
    urls: &[String],
    local: &str,
) -> String {
    if let Some(link) = relayed {
        format!(
            "Handed {tab} to the user for {minutes} minutes. Send them this link: {link}. It \
             works from any network, through tabdeputy's relay, which sees only encrypted \
             messages; keep the link private, as anyone with it can act in the tab. Then \
             call ask_human with action wait."
        )
    } else if urls.is_empty() {
        format!(
            "Handed {tab} to the user for {minutes} minutes, but this computer has no VPN \
             address, so the link works only on this computer: {local}. With a VPN such as \
             Tailscale on, cancel and start again. Then call ask_human with action wait."
        )
    } else {
        format!(
            "Handed {tab} to the user for {minutes} minutes. Send them this link: {}{}. It \
             works over the VPN only. Then call ask_human with action wait.",
            urls[0],
            if urls.len() > 1 {
                format!(" (or, on another VPN: {})", urls[1..].join(", "))
            } else {
                String::new()
            },
        )
    }
}

/// `field` as the page may see it: a password's value withheld, whatever the
/// extension sent.
fn for_page(mut field: Value) -> Value {
    if field.get("kind").and_then(Value::as_str) == Some("password")
        && let Some(map) = field.as_object_mut()
    {
        map.insert("value".to_owned(), json!(""));
        map.insert("withheld".to_owned(), json!(true));
    }
    field
}

/// Serves the page until the hand-off ends or `deadline` passes.
async fn serve_page(
    listener: TcpListener,
    listener6: Option<TcpListener>,
    shared: Arc<Shared>,
    deadline: Instant,
) {
    let mut ended = shared.status.subscribe();
    // Once the hand-off ends, the page is served a moment longer, so its next
    // requests hear how it ended.
    let mut closing: Option<Instant> = None;
    loop {
        let accepted = tokio::select! {
            () = tokio::time::sleep_until(deadline), if closing.is_none() => {
                shared.status.send_if_modified(|s| {
                    let waiting = *s == Status::Waiting;
                    if waiting {
                        *s = Status::Expired;
                    }
                    waiting
                });
                continue;
            }
            // Drops the watch's guard before awaiting again.
            () = async { let _ = ended.wait_for(|s| *s != Status::Waiting).await; }, if closing.is_none() => {
                closing = Some(Instant::now() + Duration::from_secs(3));
                continue;
            }
            () = async { tokio::time::sleep_until(closing.unwrap_or(deadline)).await; }, if closing.is_some() => return,
            accepted = listener.accept() => accepted,
            accepted = async {
                match &listener6 {
                    Some(l) => l.accept().await,
                    None => std::future::pending().await,
                }
            } => accepted,
        };
        let Ok((stream, peer)) = accepted else {
            continue;
        };
        let Ok(local) = stream.local_addr().map(|a| a.ip().to_canonical()) else {
            continue;
        };
        if !mcp_http::private_route(local, &mcp_http::vpn_addresses()) {
            tracing::info!(
                "refused hand-off connection from {peer} on {local}: not loopback or a VPN"
            );
            continue;
        }
        let shared = Arc::clone(&shared);
        tokio::spawn(async move {
            let handler = service_fn(move |request: Request<Incoming>| {
                let shared = Arc::clone(&shared);
                async move { Ok::<_, Infallible>(handle(&shared, request).await) }
            });
            let _ = http1::Builder::new()
                .serve_connection(TokioIo::new(stream), handler)
                .await;
        });
    }
}

/// A reply to one of the page's requests, however it came: over HTTP from
/// [`serve_page`], or through the relay (`handoff_relay`).
struct Answer {
    status: StatusCode,
    content_type: &'static str,
    body: String,
}

impl Answer {
    fn new(status: StatusCode, content_type: &'static str, body: &str) -> Self {
        Self {
            status,
            content_type,
            body: body.to_owned(),
        }
    }

    fn json(value: &Value) -> Self {
        Self::new(StatusCode::OK, "application/json", &value.to_string())
    }
}

async fn handle(shared: &Shared, request: Request<Incoming>) -> Reply {
    let path = request.uri().path().to_owned();
    let Some((code, rest)) = path
        .strip_prefix("/h/")
        .map(|p| p.split_once('/').unwrap_or((p, "")))
    else {
        return reply(StatusCode::NOT_FOUND, "text/plain", "Not found.");
    };
    if !serve::same_code(code, &shared.code) {
        return reply(
            StatusCode::NOT_FOUND,
            "text/plain",
            "This link is not valid.",
        );
    }
    // Only the page itself may send input: a request from another site's
    // page names that site as its origin.
    if let Some(origin) = request.headers().get(header::ORIGIN) {
        let host = request
            .headers()
            .get(header::HOST)
            .and_then(|h| h.to_str().ok());
        if host.is_none_or(|host| origin.to_str().ok() != Some(&format!("http://{host}"))) {
            return reply(StatusCode::FORBIDDEN, "text/plain", "Refused.");
        }
    }
    let method = request.method().clone();
    let query = request.uri().query().map(str::to_owned);
    let body = if method == Method::POST {
        let Some(body) = read_json(request).await else {
            return reply(StatusCode::BAD_REQUEST, "text/plain", "Send JSON.");
        };
        Some(body)
    } else {
        None
    };
    let answer = route(shared, &method, rest, query.as_deref(), body).await;
    reply(answer.status, answer.content_type, &answer.body)
}

/// Answers one of the page's requests: `rest` is its path after the code,
/// `body` the JSON a POST sent.
async fn route(
    shared: &Shared,
    method: &Method,
    rest: &str,
    query: Option<&str>,
    body: Option<Value>,
) -> Answer {
    let status = *shared.status.borrow();
    match (method, rest) {
        (&Method::GET, "") => Answer::new(StatusCode::OK, "text/html; charset=utf-8", PAGE),
        (&Method::GET, "state") => Answer::json(&json!({
            "reason": shared.reason,
            "tabId": shared.tab.to_string(),
            "status": status_word(status),
        })),
        _ if status != Status::Waiting => Answer::json(&json!({
            "status": status_word(status),
            "error": "This hand-off has ended.",
        })),
        (&Method::GET, "frame") => {
            let scale = query
                .and_then(|q| q.strip_prefix("scale="))
                .and_then(|s| s.parse::<f64>().ok())
                .map_or(DEFAULT_SCALE, |s| s.clamp(0.1, 1.0));
            let Some(tools) = shared.tools.upgrade() else {
                return gone();
            };
            match tools.handoff_frame(shared.tab, scale).await {
                Ok(frame) => {
                    shared.saw(&frame);
                    Answer::json(&frame)
                }
                Err(e) => Answer::json(&json!({"error": e.message})),
            }
        }
        (&Method::GET, "field") => {
            let Some(tools) = shared.tools.upgrade() else {
                return gone();
            };
            match tools.handoff_field(shared.tab).await {
                Ok(field) => Answer::json(&field),
                Err(e) => Answer::json(&json!({"error": e.message})),
            }
        }
        (&Method::POST, "input") => {
            let Some(body) = body else {
                return Answer::new(StatusCode::BAD_REQUEST, "text/plain", "Send JSON.");
            };
            let Some(tools) = shared.tools.upgrade() else {
                return gone();
            };
            let Some(calls) = input_calls(&body, shared.tab) else {
                return Answer::new(StatusCode::BAD_REQUEST, "text/plain", "Unknown input.");
            };
            for (tool, args) in calls {
                let result = tools.call(tool, args).await;
                if result.is_error == Some(true) {
                    return Answer::json(&json!({"error": result_text(&result)}));
                }
            }
            Answer::json(&json!({"ok": true}))
        }
        (&Method::POST, "end") => match body {
            Some(body) => end(shared, &body),
            None => Answer::new(StatusCode::BAD_REQUEST, "text/plain", "Send JSON."),
        },
        _ => Answer::new(StatusCode::NOT_FOUND, "text/plain", "Not found."),
    }
}

/// The user tapped Done or Not now.
fn end(shared: &Shared, body: &Value) -> Answer {
    let ended = if body.get("result").and_then(Value::as_str) == Some("done") {
        Status::Done
    } else {
        Status::NotNow
    };
    shared.status.send_if_modified(|s| {
        let waiting = *s == Status::Waiting;
        if waiting {
            *s = ended;
        }
        waiting
    });
    Answer::json(&json!({"status": status_word(ended)}))
}

/// Most characters one input from the page may erase with Backspace; more
/// is sent as a replacement.
const MAX_ERASE: u64 = 50;

/// The tool calls for one input from the page, on `tab`, all trusted: a tap
/// is a click at a point in CSS pixels, a drag scrolls by its length, and the
/// page's copy of a text field sends its edits as a person would make them,
/// with the cursor at the end: type what was added, backspace what was
/// removed, or select all and type over it.
fn input_calls(body: &Value, tab: TabHandle) -> Option<Vec<(&'static str, Args)>> {
    let call = |tool, pairs: &[(&str, Value)]| {
        let mut args = Args::from_iter([
            ("tabId".to_owned(), json!(tab.to_string())),
            ("trusted".to_owned(), json!(true)),
        ]);
        args.extend(pairs.iter().map(|(k, v)| ((*k).to_owned(), v.clone())));
        (tool, args)
    };
    let key = |key: &str| call("press_key", &[("key", json!(key))]);
    let mac = cfg!(target_os = "macos");
    Some(match body.get("type")?.as_str()? {
        "click" => {
            let x = body.get("x")?.as_f64()?.round();
            let y = body.get("y")?.as_f64()?.round();
            vec![call("click", &[("x", json!(x)), ("y", json!(y))])]
        }
        "scroll" => {
            let direction = body.get("direction")?.as_str()?;
            if !["up", "down", "left", "right"].contains(&direction) {
                return None;
            }
            let amount = body.get("amount")?.as_u64()?.clamp(1, 5000);
            // A scroll has no trusted form: it takes no `trusted`.
            let args = Args::from_iter([
                ("tabId".to_owned(), json!(tab.to_string())),
                ("direction".to_owned(), json!(direction)),
                ("amount".to_owned(), json!(amount)),
            ]);

            vec![("scroll", args)]
        }
        "key" => {
            let name = body.get("key")?.as_str()?;
            if name != "Enter" {
                return None;
            }
            vec![key(name)]
        }
        // The cursor to the end of the field, where the edits below assume it.
        "to_end" => {
            let multiline = body.get("multiline")?.as_bool()?;
            vec![key(match (mac, multiline) {
                (true, false) => "Meta+ArrowRight",
                (true, true) => "Meta+ArrowDown",
                (false, false) => "End",
                (false, true) => "Control+End",
            })]
        }
        "append" => {
            let text = body.get("text")?.as_str()?;
            if text.is_empty() {
                return None;
            }
            vec![call("type_text", &[("text", json!(text))])]
        }
        "erase" => {
            let count = body.get("count")?.as_u64()?;
            if !(1..=MAX_ERASE).contains(&count) {
                return None;
            }
            (0..count).map(|_| key("Backspace")).collect()
        }
        "replace" => {
            let text = body.get("text")?.as_str()?;
            let then = if text.is_empty() {
                key("Backspace")
            } else {
                call("type_text", &[("text", json!(text))])
            };
            vec![key(if mac { "Meta+a" } else { "Control+a" }), then]
        }
        _ => return None,
    })
}

/// The tab's address in a screenshot reply.
fn frame_url(frame: Option<&Value>) -> Option<String> {
    frame?.get("url")?.as_str().map(str::to_owned)
}

fn status_word(status: Status) -> &'static str {
    match status {
        Status::Waiting => "waiting",
        Status::Done => "done",
        Status::NotNow => "not_now",
        Status::Expired => "expired",
        Status::Cancelled => "cancelled",
    }
}

fn result_text(result: &CallToolResult) -> String {
    result
        .content
        .iter()
        .filter_map(|c| match c {
            ContentBlock::Text(t) => Some(t.text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join(" ")
}

async fn read_json(request: Request<Incoming>) -> Option<Value> {
    let body = Limited::new(request.into_body(), MAX_BODY)
        .collect()
        .await
        .ok()?;
    serde_json::from_slice(&body.to_bytes()).ok()
}

fn gone() -> Answer {
    Answer::new(StatusCode::GONE, "text/plain", "tabdeputy has stopped.")
}

fn reply(status: StatusCode, content_type: &'static str, body: &str) -> Reply {
    let mut reply = Response::new(Full::new(Bytes::from(body.to_owned())).boxed());
    *reply.status_mut() = status;
    let headers = reply.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static(content_type),
    );
    // The link is the key: keep it out of caches and other sites' logs.
    headers.insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        header::HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::X_FRAME_OPTIONS,
        header::HeaderValue::from_static("DENY"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        header::HeaderValue::from_static(
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; \
             img-src data:; connect-src 'self'; frame-ancestors 'none'",
        ),
    );
    reply
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tab() -> TabHandle {
        TabHandle {
            browser: 1,
            tab: 42,
        }
    }

    /// The calls for `body`: each tool with its key, text or point.
    fn calls(body: &Value) -> Option<Vec<(&'static str, Value)>> {
        Some(
            input_calls(body, tab())?
                .into_iter()
                .map(|(tool, args)| {
                    if tool != "scroll" {
                        assert_eq!(args.get("trusted"), Some(&json!(true)));
                    }
                    assert_eq!(args.get("tabId"), Some(&json!("b1t42")));
                    let what = ["key", "text", "direction"]
                        .iter()
                        .find_map(|k| args.get(*k).cloned())
                        .unwrap_or_else(|| json!([args["x"], args["y"]]));
                    (tool, what)
                })
                .collect(),
        )
    }

    #[test]
    fn a_tap_is_a_click_and_a_drag_scrolls() {
        assert_eq!(
            calls(&json!({"type": "click", "x": 10.4, "y": 20.6})),
            Some(vec![("click", json!([10.0, 21.0]))])
        );
        assert_eq!(
            calls(&json!({"type": "scroll", "direction": "down", "amount": 120})),
            Some(vec![("scroll", json!("down"))])
        );
        assert_eq!(
            calls(&json!({"type": "scroll", "direction": "away", "amount": 1})),
            None
        );
    }

    #[test]
    fn a_frame_from_another_address_wakes_wait() {
        let (status, _) = watch::channel(Status::Waiting);
        let shared = Shared {
            tools: Weak::new(),
            tab: tab(),
            reason: String::new(),
            code: String::new(),
            status,
            url: watch::Sender::new("https://a.test/".to_owned()),
        };
        let mut url = shared.url.subscribe();
        shared.saw(&json!({"url": "https://a.test/"}));
        shared.saw(&json!({"image": "x"}));
        assert!(!url.has_changed().unwrap());
        shared.saw(&json!({"url": "https://a.test/next"}));
        assert!(url.has_changed().unwrap());
        assert_eq!(*url.borrow_and_update(), "https://a.test/next");
    }

    #[test]
    fn a_password_never_reaches_the_page() {
        let field = for_page(json!({"value": "hunter2", "kind": "password"}));
        assert_eq!(field["value"], "");
        assert_eq!(field["withheld"], true);
        let field = for_page(json!({"value": "Jo", "kind": "text"}));
        assert_eq!(field["value"], "Jo");
        assert!(field.get("withheld").is_none());
    }

    #[test]
    fn only_enter_is_sent_as_a_key() {
        assert!(calls(&json!({"type": "key", "key": "Enter"})).is_some());
        assert!(calls(&json!({"type": "key", "key": "Control+w"})).is_none());
        assert!(calls(&json!({"type": "navigate"})).is_none());
    }

    #[test]
    fn edits_are_typed_backspaced_or_typed_over() {
        let select_all = json!(if cfg!(target_os = "macos") {
            "Meta+a"
        } else {
            "Control+a"
        });
        assert_eq!(
            calls(&json!({"type": "append", "text": "in"})),
            Some(vec![("type_text", json!("in"))])
        );
        assert_eq!(
            calls(&json!({"type": "erase", "count": 2})),
            Some(vec![("press_key", json!("Backspace")); 2])
        );
        assert!(calls(&json!({"type": "erase", "count": MAX_ERASE + 1})).is_none());
        assert_eq!(
            calls(&json!({"type": "replace", "text": "Robin"})),
            Some(vec![
                ("press_key", select_all.clone()),
                ("type_text", json!("Robin"))
            ])
        );
        assert_eq!(
            calls(&json!({"type": "replace", "text": ""})),
            Some(vec![
                ("press_key", select_all),
                ("press_key", json!("Backspace"))
            ])
        );
    }
}
