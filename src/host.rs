//! The native messaging host. The browser starts one per profile when the
//! extension calls `runtime.connectNative`, talks to it over stdin and stdout,
//! and stops it by closing stdin. It relays between that extension and every
//! server that connects to its pipe or socket. `tabdeputy serve` (serve.rs) runs
//! the same relay for a browser that reaches it over HTTP instead.
//!
//! Messages carry a `type`. From the extension: `hello` (once, first),
//! `response` (tagged with the `server` it answers) and `event`. From a server:
//! `hello` (once, first) and `request`. The host adds or strips the `server`
//! tag and otherwise passes messages through unchanged.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail};
use interprocess::local_socket::tokio::{Stream, prelude::*};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    sync::{Mutex, mpsc},
    task::JoinSet,
};

use crate::{
    ipc, paths,
    protocol::{MAX_FRAME_TO_BROWSER, read_frame, write_frame},
};

/// What a host publishes in the runtime directory so servers can find it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRecord {
    /// The host's process id; also the record's file name.
    pub pid: u32,
    /// Pipe name or socket path to connect to.
    pub endpoint: String,
    /// The profile's short handle, such as `b1`, which prefixes tab handles.
    pub handle: String,
    /// `chrome`, `edge`, `brave`, `chromium` or `firefox`, as the extension
    /// reported it.
    pub browser: String,
    /// The browser's version, as the extension reported it.
    pub browser_version: String,
    /// A name the user gave this profile in the extension, if any.
    pub profile_name: Option<String>,
    /// The extension's version.
    pub extension_version: String,
    /// This binary's version.
    pub host_version: String,
}

/// What the extension says first.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionHello {
    browser: String,
    #[serde(default)]
    browser_version: String,
    extension_version: String,
    profile_id: String,
    profile_name: Option<String>,
}

type ServerId = u64;

struct Server {
    info: Value,
    to_server: mpsc::UnboundedSender<Value>,
}

/// One browser's end of a host: the extension's messages in, and a way to
/// send it messages.
pub struct BrowserLink {
    /// Messages from the extension, in order. Ends when the browser leaves.
    pub incoming: mpsc::UnboundedReceiver<Value>,
    /// Messages to the extension.
    pub outgoing: mpsc::UnboundedSender<Value>,
    /// The largest message the browser accepts, if it has a limit.
    pub max_message: Option<usize>,
    /// When the extension was last heard from, for a browser that can stop
    /// without leaving: Firefox for Android in the background.
    pub heard: Option<Arc<Heard>>,
}

/// When the extension last showed it was running.
pub struct Heard(StdMutex<Instant>);

impl Heard {
    /// Heard from just now.
    #[must_use]
    pub fn new() -> Self {
        Self(StdMutex::new(Instant::now()))
    }

    /// Notes that the extension was heard from.
    pub fn touch(&self) {
        *self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Instant::now();
    }

    /// How long the extension has been silent.
    pub(crate) fn quiet_for(&self) -> Duration {
        self.last().elapsed()
    }

    /// Makes it look as if the extension was last heard from at `when`.
    #[cfg(test)]
    pub(crate) fn set_last(&self, when: Instant) {
        *self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = when;
    }

    fn last(&self) -> Instant {
        *self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

impl Default for Heard {
    fn default() -> Self {
        Self::new()
    }
}

/// Silence after which the extension is probably stopped: it calls in every
/// 20 s while it runs (background-serve.js).
const QUIET: Duration = Duration::from_secs(45);
/// How long a request sent to a silent extension may go unanswered before
/// the server is told the browser is paused. Firefox brought back to the
/// front answers well within it.
const GRACE: Duration = Duration::from_secs(5);

/// After `grace`, tells the server its request `id` won't be answered,
/// unless the extension has been heard from since `sent`.
async fn answer_if_silent(
    heard: Arc<Heard>,
    sent: Instant,
    grace: Duration,
    id: Value,
    to_server: mpsc::UnboundedSender<Value>,
) {
    tokio::time::sleep(grace).await;
    if heard.last() >= sent {
        return;
    }
    let _ = to_server.send(json!({
        "type": "response",
        "id": id,
        "success": false,
        "errorCode": "browser_paused",
        "error": "Firefox seems to be in the background: Firefox for Android stops tabdeputy \
                  about a minute after it leaves the screen. Ask the user to bring Firefox \
                  to the front, then try again.",
        "retryable": true,
        "recoveryAction": "ask_user",
    }));
}

struct Shared {
    to_browser: mpsc::UnboundedSender<Value>,
    max_message: Option<usize>,
    heard: Option<Arc<Heard>>,
    servers: Mutex<HashMap<ServerId, Server>>,
    next_id: AtomicU64,
}

impl Shared {
    fn send_to_browser(&self, message: Value) -> Result<()> {
        // A frame the browser would refuse disconnects the whole port, so
        // refuse it here instead; the sender gets nothing back and times out.
        if let Some(max) = self.max_message {
            let size = serde_json::to_vec(&message)?.len();
            if size > max {
                bail!("a {size} byte message is over the browser's {max} byte limit");
            }
        }
        self.to_browser
            .send(message)
            .map_err(|_| anyhow::anyhow!("the browser has gone"))
    }

    /// Tells the extension which servers are connected, for its popup.
    async fn announce_servers(&self) -> Result<()> {
        let list: Vec<Value> = {
            let servers = self.servers.lock().await;
            let mut ids: Vec<_> = servers.keys().copied().collect();
            ids.sort_unstable();
            ids.iter()
                .map(|id| {
                    let mut info = servers[id].info.clone();
                    info["id"] = json!(id);
                    info
                })
                .collect()
        };
        self.send_to_browser(json!({"type": "servers", "servers": list}))
    }
}

/// Runs the native messaging host until the browser closes stdin.
///
/// # Errors
///
/// When the extension's first message is not a valid `hello`, or the pipe
/// cannot be created.
pub async fn run(launched_by: &[String]) -> Result<()> {
    tracing::info!(?launched_by, "native host starting");
    let (to_host, incoming) = mpsc::unbounded_channel();
    let (outgoing, mut to_stdout) = mpsc::unbounded_channel();
    let reader = tokio::spawn(async move {
        let mut stdin = tokio::io::stdin();
        loop {
            match read_frame(&mut stdin).await {
                Ok(Some(message)) => {
                    if to_host.send(message).is_err() {
                        break;
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    tracing::warn!("reading from the browser: {e}");
                    break;
                }
            }
        }
    });
    let writer = tokio::spawn(async move {
        if let Err(e) = pump_frames(&mut tokio::io::stdout(), &mut to_stdout).await {
            tracing::warn!("writing to the browser: {e}");
        }
    });
    let result = relay(BrowserLink {
        incoming,
        outgoing,
        max_message: Some(MAX_FRAME_TO_BROWSER),
        heard: None,
    })
    .await;
    reader.abort();
    writer.abort();
    result
}

/// Relays between one browser and every server that connects, until the
/// browser leaves. Servers still connected then are dropped with it.
///
/// # Errors
///
/// When the extension's first message is not a valid `hello`, or the pipe
/// cannot be created.
pub async fn relay(
    BrowserLink {
        mut incoming,
        outgoing,
        max_message,
        heard,
    }: BrowserLink,
) -> Result<()> {
    let hello = incoming
        .recv()
        .await
        .context("the browser closed the port before saying hello")?;
    if hello["type"] != "hello" {
        bail!("expected hello from the extension, got {hello}");
    }
    let hello: ExtensionHello =
        serde_json::from_value(hello).context("reading the extension's hello")?;
    let handle = paths::profile_handle(&hello.profile_id)?;

    let hosts_dir = paths::hosts_dir()?;
    let endpoint = ipc::new_endpoint_name(&hosts_dir);
    let listener = ipc::listen(&endpoint).with_context(|| format!("listening on {endpoint}"))?;
    let record = HostRecord {
        pid: std::process::id(),
        endpoint,
        handle: handle.clone(),
        browser: hello.browser,
        browser_version: hello.browser_version,
        profile_name: hello.profile_name,
        extension_version: hello.extension_version,
        host_version: env!("TABDEPUTY_VERSION").to_owned(),
    };
    let record_path = hosts_dir.join(format!("{}.json", record.pid));
    paths::write_atomically(&record_path, &serde_json::to_vec_pretty(&record)?)?;
    let _cleanup = RemoveOnDrop(record_path, record.endpoint.clone());

    let shared = Arc::new(Shared {
        to_browser: outgoing,
        max_message,
        heard,
        servers: Mutex::new(HashMap::new()),
        next_id: AtomicU64::new(1),
    });
    shared.send_to_browser(json!({
        "type": "hello",
        "handle": handle,
        "hostVersion": record.host_version,
    }))?;
    shared.announce_servers().await?;

    // Dropping the set when the browser leaves aborts every server's task,
    // which closes its connection; `tabdeputy serve` outlives its browsers.
    let mut server_tasks = JoinSet::new();
    loop {
        tokio::select! {
            message = incoming.recv() => {
                match message {
                    Some(message) => route_from_browser(&shared, message).await,
                    None => break,
                }
            }
            conn = listener.accept() => {
                match conn {
                    Ok(conn) => {
                        server_tasks.spawn(serve_server(Arc::clone(&shared), conn));
                    }
                    Err(e) => tracing::warn!("accepting a server: {e}"),
                }
            }
            // Reap finished tasks so the set doesn't grow.
            Some(_) = server_tasks.join_next(), if !server_tasks.is_empty() => {}
        }
    }
    tracing::info!("the browser left; host stopping");
    Ok(())
}

async fn route_from_browser(shared: &Shared, mut message: Value) {
    let Some(server) = message.get("server").and_then(Value::as_u64) else {
        tracing::debug!("message from the browser for no server: {message}");
        return;
    };
    if let Some(obj) = message.as_object_mut() {
        obj.remove("server");
    }
    if let Some(s) = shared.servers.lock().await.get(&server) {
        // A closed channel means the server just left; nothing to do.
        let _ = s.to_server.send(message);
    }
}

async fn serve_server(shared: Arc<Shared>, stream: Stream) {
    // `&Stream` reads and writes, so the reader below and the writer task
    // share one stream rather than splitting it.
    let stream = Arc::new(stream);
    let mut recv = &*stream;
    let writer_stream = Arc::clone(&stream);
    let hello = match read_frame(&mut recv).await {
        Ok(Some(hello)) if hello["type"] == "hello" => hello,
        other => {
            tracing::warn!("a server connected without a hello: {other:?}");
            return;
        }
    };
    let id = shared.next_id.fetch_add(1, Ordering::Relaxed);
    let (to_server, mut outbox) = mpsc::unbounded_channel();
    let to_this_server = to_server.clone();
    let info = json!({
        "name": hello["name"],
        "folder": hello["folder"],
        "client": hello["client"],
        "version": hello["version"],
    });
    shared
        .servers
        .lock()
        .await
        .insert(id, Server { info, to_server });
    if let Err(e) = shared.announce_servers().await {
        tracing::warn!("telling the extension about a server: {e:#}");
    }
    let writer = tokio::spawn(async move {
        let mut send = &*writer_stream;
        let _ = write_frame(&mut send, &json!({"type": "welcome", "server": id})).await;
        let _ = pump_frames(&mut send, &mut outbox).await;
    });

    loop {
        match read_frame(&mut recv).await {
            Ok(Some(mut message)) => {
                if message["type"] != "request" {
                    continue;
                }
                let request_id = message["id"].clone();
                message["server"] = json!(id);
                // Sent all the same: Firefox may just have come back.
                let silent = shared.heard.as_ref().filter(|h| h.quiet_for() > QUIET);
                if let Err(e) = shared.send_to_browser(message) {
                    tracing::warn!("forwarding a request: {e:#}");
                } else if let Some(heard) = silent {
                    tokio::spawn(answer_if_silent(
                        Arc::clone(heard),
                        Instant::now(),
                        GRACE,
                        request_id,
                        to_this_server.clone(),
                    ));
                }
            }
            Ok(None) => break,
            Err(e) => {
                tracing::warn!("reading from server {id}: {e}");
                break;
            }
        }
    }
    shared.servers.lock().await.remove(&id);
    writer.abort();
    if let Err(e) = shared.announce_servers().await {
        tracing::warn!("telling the extension a server left: {e:#}");
    }
}

/// Writes each message from `messages` as a frame, until the channel closes
/// or a write fails.
async fn pump_frames<W: tokio::io::AsyncWrite + Unpin>(
    writer: &mut W,
    messages: &mut mpsc::UnboundedReceiver<Value>,
) -> std::io::Result<()> {
    while let Some(message) = messages.recv().await {
        write_frame(writer, &message).await?;
    }
    Ok(())
}

/// Removes the host record, and on Unix the socket file, when the host stops.
struct RemoveOnDrop(PathBuf, String);

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        if cfg!(unix) {
            let _ = std::fs::remove_file(&self.1);
        }
    }
}

/// Whether the command line is one a browser uses to start a native host:
/// Chromium passes the caller's origin, `chrome-extension://<id>/`, and
/// Firefox passes the host manifest's path and the extension's id.
#[must_use]
pub fn is_browser_launch(args: &[String]) -> bool {
    match args {
        [first, ..] if first.starts_with("chrome-extension://") => true,
        [manifest, id] => {
            std::path::Path::new(manifest)
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("json"))
                && id.contains('@')
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    /// Runs `answer_if_silent` with a short grace, touching `heard` partway
    /// through if asked, and returns what the server was sent.
    async fn after_grace(touch: bool) -> Option<Value> {
        let heard = Arc::new(Heard::new());
        let (to_server, mut outbox) = mpsc::unbounded_channel();
        let watch = tokio::spawn(answer_if_silent(
            Arc::clone(&heard),
            Instant::now(),
            Duration::from_millis(200),
            json!(7),
            to_server,
        ));
        if touch {
            tokio::time::sleep(Duration::from_millis(50)).await;
            heard.touch();
        }
        watch.await.unwrap();
        outbox.try_recv().ok()
    }

    #[tokio::test]
    async fn a_silent_extension_is_reported_paused() {
        let answer = after_grace(false).await.expect("an answer");
        assert_eq!(answer["type"], "response");
        assert_eq!(answer["id"], 7);
        assert_eq!(answer["success"], false);
        assert_eq!(answer["errorCode"], "browser_paused");
        assert_eq!(answer["recoveryAction"], "ask_user");
    }

    #[tokio::test]
    async fn an_extension_heard_from_meanwhile_answers_for_itself() {
        assert_eq!(after_grace(true).await, None);
    }

    #[test]
    fn touching_resets_the_silence() {
        let heard = Heard::new();
        heard.set_last(Instant::now().checked_sub(Duration::from_secs(60)).unwrap());
        assert!(heard.quiet_for() > QUIET);
        heard.touch();
        assert!(heard.quiet_for() < Duration::from_secs(1));
    }

    #[test]
    fn recognises_browser_launches() {
        assert!(is_browser_launch(&args(&[
            "chrome-extension://abcdefghijklmnopabcdefghijklmnop/",
            "--parent-window=0"
        ])));
        assert!(is_browser_launch(&args(&[
            "C:\\Users\\u\\AppData\\Local\\tabdeputy\\firefox.json",
            "tabdeputy@zomp.com"
        ])));
        assert!(!is_browser_launch(&args(&[])));
        assert!(!is_browser_launch(&args(&["doctor"])));
        assert!(!is_browser_launch(&args(&["--name", "x"])));
    }
}
