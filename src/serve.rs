//! `tabdeputy serve`: the host for a browser without native messaging, which
//! means Firefox for Android and Safari. It runs on the same device (in Termux
//! on Android) and listens on 127.0.0.1. The extension keeps a server-sent
//! event stream open (`GET /events`) for messages from tabdeputy, and sends its
//! own with `POST /msg`. It is not a WebSocket because Firefox for Android
//! upgrades a WebSocket to localhost to TLS (see `docs/design.md`).
//!
//! Any app on the device can reach a port on 127.0.0.1, and can listen on it
//! while tabdeputy isn't running. So the pairing code the user copied into
//! tabdeputy's options is never sent: tabdeputy and the extension each prove they
//! know it, with an HMAC keyed with it (`/hello`, then `/events`; see
//! background-serve.ts), and later requests carry the session id only the
//! event stream reveals. Before any of that, a request is refused if its
//! `Host` is not loopback (a web page using DNS rebinding) or its `Origin` is
//! not an extension.

use std::collections::VecDeque;
use std::net::IpAddr;
use std::{
    collections::HashMap,
    fmt::Write as _,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use hmac::{KeyInit, Mac};

use anyhow::{Context, Result};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Mutex, mpsc, oneshot},
};

use crate::{
    host::{self, BrowserLink, Heard},
    mcp_http, paths,
    protocol::MAX_FRAME,
    update::hex,
};

/// The port tabdeputy's options suggest. Any free port works, as long as both
/// sides use the same one.
pub const DEFAULT_PORT: u16 = 47_390;

/// How long a client has to send a request's headers.
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
/// The most a request's headers may take up.
const MAX_HEAD: usize = 16 * 1024;
/// How often the event stream sends a comment, so a dead connection is noticed.
const KEEPALIVE: Duration = Duration::from_secs(15);
/// How many connections may still be sending their headers. Any app can
/// connect, so past this the oldest is closed to make room for the new one:
/// holding every slot can't lock the extension out.
const MAX_WAITING: usize = 32;
/// How long a message body may take to arrive, once its session is known.
const BODY_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a challenge from `/hello` can be answered.
const CHALLENGE_LIFETIME: Duration = Duration::from_secs(30);

/// Runs `tabdeputy serve` until it is stopped, after printing where.
///
/// # Errors
///
/// As for [`bind`], or when a listener fails.
pub async fn run(port: u16, new_code: bool, mcp: Option<mcp_http::Options>) -> Result<()> {
    let bound = bind(port, new_code, mcp).await?;
    bound.print();
    bound.run().await
}

/// `tabdeputy serve`, listening and ready to run.
pub struct Bound {
    listener: TcpListener,
    code: String,
    mcp: Option<mcp_http::Bound>,
}

/// Reads or makes the codes and takes the ports, so that a port already in
/// use is reported before anything runs.
///
/// # Errors
///
/// When the pairing code or MCP token cannot be read or saved, or a port is
/// taken.
pub async fn bind(port: u16, new_code: bool, mcp: Option<mcp_http::Options>) -> Result<Bound> {
    let code = saved_code("pairing-code", new_code)?;
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .with_context(|| format!("listening on 127.0.0.1:{port}"))?;
    let mcp = match mcp {
        Some(options) => Some(mcp_http::bind(options).await?),
        None => None,
    };
    Ok(Bound {
        listener,
        code,
        mcp,
    })
}

impl Bound {
    /// Prints the ports and codes, for the user to copy.
    pub fn print(&self) {
        let port = self.listener.local_addr().map_or(0, |a| a.port());
        println!(
            "tabdeputy {} is listening on 127.0.0.1:{port}.",
            env!("TABDEPUTY_VERSION")
        );
        println!("Pairing code: {}", self.code);
        println!("In Firefox or Safari, open tabdeputy's options and enter this port and code.");
        if let Some(mcp) = &self.mcp {
            mcp.print();
        }
    }

    /// Serves until a listener fails.
    ///
    /// # Errors
    ///
    /// When accepting a connection fails.
    pub async fn run(self) -> Result<()> {
        let browser = serve(self.listener, &self.code, |link| {
            tokio::spawn(async move {
                if let Err(e) = host::relay(link).await {
                    tracing::warn!("browser session ended: {e:#}");
                }
            });
        });
        match self.mcp {
            Some(mcp) => tokio::try_join!(browser, mcp.run()).map(|_| ()),
            None => browser.await,
        }
    }
}

/// The code saved in the data directory under `name`, or a new one when there
/// is none or `new` asks.
pub(crate) fn saved_code(name: &str, new: bool) -> Result<String> {
    let dir = paths::data_dir()?;
    paths::create_private_dir(&dir)?;
    let file = dir.join(name);
    if !new
        && let Ok(saved) = std::fs::read_to_string(&file)
        && let saved = saved.trim()
        && normalize(saved).len() == CODE_CHARS
    {
        return Ok(saved.to_owned());
    }
    let code = generate_code()?;
    paths::write_atomically(&file, code.as_bytes())?;
    Ok(code)
}

/// Crockford's base32: no I, L, O or U, so a code read off a screen is
/// typed back without confusion.
const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/// 24 characters of 5 bits each: 120 bits.
const CODE_CHARS: usize = 24;

pub(crate) fn generate_code() -> Result<String> {
    let mut bytes = [0u8; CODE_CHARS];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("no random numbers: {e}"))?;
    let mut code = String::new();
    for (i, b) in bytes.iter().enumerate() {
        if i > 0 && i % 4 == 0 {
            code.push('-');
        }
        code.push(char::from(ALPHABET[usize::from(b & 31)]));
    }
    Ok(code)
}

/// A code as compared: upper case, without separators, with the letters
/// Crockford's base32 leaves out read as the digits they look like.
pub(crate) fn normalize(code: &str) -> String {
    code.chars()
        .filter(|c| !matches!(c, '-' | ' ' | '_'))
        .map(|c| match c.to_ascii_uppercase() {
            'O' => '0',
            'I' | 'L' => '1',
            c => c,
        })
        .collect()
}

/// Compares a code as given with one already normalized, in time that
/// depends only on the lengths, so the code can't be guessed a character at a
/// time by timing.
pub(crate) fn same_code(given: &str, normalized: &str) -> bool {
    same_secret(&normalize(given), normalized)
}

/// Compares two secrets in time that depends only on their lengths.
fn same_secret(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0, |acc, (x, y)| acc | (x ^ y))
            == 0
}

struct Session {
    id: String,
    to_host: mpsc::UnboundedSender<Value>,
    /// Dropped when another stream replaces this one, which ends it.
    _stop: oneshot::Sender<()>,
}

/// What `serve` does with a new browser session: `run` starts a relay.
type Start = Box<dyn Fn(BrowserLink) + Send + Sync>;

/// HMAC-SHA256 keyed with the pairing code: how each side shows it knows the
/// code without sending it.
type Proof = hmac::Hmac<sha2::Sha256>;

/// Connections that haven't yet shown they are wanted (sent their headers,
/// or the token). Any device that can reach the port can open them, so past
/// a limit one is closed to make room: the oldest of the address holding the
/// most. So one device flooding the port can't use up the process's files or
/// push out another device's connections, only its own. (On loopback every
/// connection has the same address, and the oldest goes.)
pub(crate) struct WaitingRoom {
    limit: usize,
    inner: std::sync::Mutex<Waiting>,
}

/// The waiting connections, oldest first: id, address, and what closes it.
#[derive(Default)]
struct Waiting {
    next: u64,
    queue: VecDeque<(u64, IpAddr, oneshot::Sender<()>)>,
}

impl WaitingRoom {
    pub(crate) fn new(limit: usize) -> Self {
        Self {
            limit,
            inner: std::sync::Mutex::default(),
        }
    }

    /// Counts a new connection from `peer` as waiting, closing one if there
    /// are too many: its id, and what tells it to close.
    pub(crate) fn enter(&self, peer: IpAddr) -> (u64, oneshot::Receiver<()>) {
        let (close, closed) = oneshot::channel();
        let mut waiting = self.inner.lock().expect("not poisoned");
        let id = waiting.next;
        waiting.next += 1;
        waiting.queue.push_back((id, peer, close));
        if waiting.queue.len() > self.limit {
            let mut counts: HashMap<IpAddr, usize> = HashMap::new();
            for (_, ip, _) in &waiting.queue {
                *counts.entry(*ip).or_default() += 1;
            }
            let most = counts.values().copied().max().unwrap_or(0);
            // The oldest connection of an address holding the most.
            if let Some(at) = waiting
                .queue
                .iter()
                .position(|(_, ip, _)| counts[ip] == most)
                && let Some((_, _, oldest)) = waiting.queue.remove(at)
            {
                let _ = oldest.send(());
            }
        }
        (id, closed)
    }

    /// Stops counting `id`; it is no longer closed to make room.
    pub(crate) fn leave(&self, id: u64) {
        self.inner
            .lock()
            .expect("not poisoned")
            .queue
            .retain(|(waiting, _, _)| *waiting != id);
    }
}

struct State {
    /// The pairing code, normalized once.
    code: String,
    /// The `Host` values a request may carry: this port on loopback.
    hosts: [String; 3],
    current: Mutex<Option<Session>>,
    /// The port, which every proof names: otherwise an app on another port
    /// could pass the proofs between the extension and tabdeputy and sit in
    /// the middle.
    port: String,
    /// Signs challenges, so a challenge needs no memory until it is answered
    /// and asking for many can't push out the extension's. Made at start.
    challenge_key: [u8; 32],
    /// Challenges answered, until they expire, so each is used once.
    answered: std::sync::Mutex<HashMap<String, Instant>>,
    waiting: WaitingRoom,
    /// When the extension last sent a request in its session.
    heard: Arc<Heard>,
    start: Start,
}

impl State {
    fn proof(&self, label: &str, parts: &[&str]) -> Proof {
        proof(&self.code, &self.port, label, parts)
    }

    fn sign(&self, label: &str, parts: &[&str]) -> String {
        hex(&self.proof(label, parts).finalize().into_bytes())
    }

    /// Whether `given` is the proof of `parts`, compared in constant time.
    fn verify(&self, label: &str, parts: &[&str], given: &str) -> bool {
        from_hex(given).is_some_and(|given| self.proof(label, parts).verify_slice(&given).is_ok())
    }

    /// The tag that shows tabdeputy made a challenge for `nonce` at `time`.
    fn challenge_tag(&self, random: &str, time: &str, nonce: &str) -> Proof {
        let mut tag = <Proof as KeyInit>::new_from_slice(&self.challenge_key)
            .expect("HMAC takes a key of any length");
        tag.update(format!("challenge|{random}|{time}|{nonce}").as_bytes());
        tag
    }

    /// A new challenge for the extension's `nonce`: 128 random bits, the time
    /// in seconds and a tag over both and the nonce, all in hex.
    fn new_challenge(&self, nonce: &str) -> Option<String> {
        let random = random_id()?;
        let time = format!("{:016x}", unix_seconds());
        let tag = hex(&self
            .challenge_tag(&random, &time, nonce)
            .finalize()
            .into_bytes());
        Some(format!("{random}{time}{tag}"))
    }

    /// Whether `challenge` is one tabdeputy made for `nonce`, not yet expired.
    fn challenge_is_ours(&self, challenge: &str, nonce: &str) -> bool {
        let (Some(random), Some(time), Some(tag)) = (
            challenge.get(..32),
            challenge.get(32..48),
            challenge.get(48..),
        ) else {
            return false;
        };
        let Ok(made) = u64::from_str_radix(time, 16) else {
            return false;
        };
        let age = unix_seconds().checked_sub(made);
        age.is_some_and(|age| age < CHALLENGE_LIFETIME.as_secs())
            && from_hex(tag).is_some_and(|tag| {
                self.challenge_tag(random, time, nonce)
                    .verify_slice(&tag)
                    .is_ok()
            })
    }

    /// Marks `challenge` answered: false if it already was. Only a right
    /// proof gets here, so only the extension adds to this.
    fn first_answer(&self, challenge: &str) -> bool {
        let mut answered = self.answered.lock().expect("not poisoned");
        answered.retain(|_, at| at.elapsed() < CHALLENGE_LIFETIME);
        answered
            .insert(challenge.to_owned(), Instant::now())
            .is_none()
    }

    /// Whether `id` names the current session.
    async fn in_session(&self, id: &str) -> bool {
        self.current
            .lock()
            .await
            .as_ref()
            .is_some_and(|s| same_secret(&s.id, id))
    }
}

/// A proof of the normalized `code`, as background-serve.ts makes it too:
/// HMAC-SHA256 over `label|port|part|part`.
fn proof(code: &str, port: &str, label: &str, parts: &[&str]) -> Proof {
    let mut proof = <Proof as KeyInit>::new_from_slice(code.as_bytes())
        .expect("HMAC takes a key of any length");
    proof.update(format!("{label}|{port}|{}", parts.join("|")).as_bytes());
    proof
}

fn unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// 128 random bits in hex, or `None` if the system has no random numbers.
fn random_id() -> Option<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).ok()?;
    Some(hex(&bytes))
}

fn from_hex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok())
        .collect()
}

/// A nonce the extension may send: hex, long enough to be its own, and with
/// nothing that could run into the next part of a proof.
fn is_nonce(text: &str) -> bool {
    (16..=64).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Serves on `listener`, handing each browser session to `start`.
async fn serve(
    listener: TcpListener,
    code: &str,
    start: impl Fn(BrowserLink) + Send + Sync + 'static,
) -> Result<()> {
    let port = listener.local_addr()?.port();
    let mut challenge_key = [0u8; 32];
    getrandom::fill(&mut challenge_key).map_err(|e| anyhow::anyhow!("no random numbers: {e}"))?;
    let state = Arc::new(State {
        code: normalize(code),
        hosts: [
            format!("127.0.0.1:{port}"),
            format!("localhost:{port}"),
            format!("[::1]:{port}"),
        ],
        current: Mutex::new(None),
        port: port.to_string(),
        challenge_key,
        answered: std::sync::Mutex::new(HashMap::new()),
        waiting: WaitingRoom::new(MAX_WAITING),
        heard: Arc::new(Heard::new()),
        start: Box::new(start),
    });
    loop {
        // Running out of file handles, say, passes; it must not end serve.
        let stream = match listener.accept().await {
            Ok((stream, _)) => stream,
            Err(e) => {
                tracing::warn!("accepting a connection: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        tokio::spawn(handle(Arc::clone(&state), stream));
    }
}

#[derive(Debug)]
struct Request {
    method: String,
    path: String,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
    /// From `Content-Length`; the body itself is read only once the request
    /// has shown it belongs to the session (`read_body`).
    length: usize,
    /// What was read past the headers: the start of the body.
    body: Vec<u8>,
}

async fn read_head<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Request> {
    let mut buf = Vec::new();
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        anyhow::ensure!(buf.len() <= MAX_HEAD, "request headers too large");
        let mut chunk = [0u8; 4096];
        let n = reader.read(&mut chunk).await?;
        anyhow::ensure!(n > 0, "connection closed mid-request");
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = std::str::from_utf8(&buf[..head_end]).context("request headers not UTF-8")?;
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or_default().split(' ');
    let method = first.next().unwrap_or_default().to_owned();
    let target = first.next().unwrap_or_default();
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let path = path.to_owned();
    let query = query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
    let headers: HashMap<String, String> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_owned()))
        .collect();
    let length: usize = headers
        .get("content-length")
        .map_or(Ok(0), |v| v.parse())
        .context("bad Content-Length")?;
    anyhow::ensure!(length <= MAX_FRAME as usize, "request body too large");
    let body = buf.split_off(head_end + 4);
    Ok(Request {
        method,
        path,
        query,
        headers,
        length,
        body,
    })
}

/// Reads the rest of `request`'s body.
async fn read_body<R: AsyncRead + Unpin>(reader: &mut R, request: &mut Request) -> Result<()> {
    request.body.truncate(request.length);
    let rest = request.length - request.body.len();
    reader
        .take(rest as u64)
        .read_to_end(&mut request.body)
        .await?;
    anyhow::ensure!(
        request.body.len() == request.length,
        "connection closed mid-request"
    );
    Ok(())
}

/// The headers that let the extension's page read a response.
fn cors(out: &mut String, origin: Option<&str>) {
    if let Some(origin) = origin {
        let _ = write!(
            out,
            "Access-Control-Allow-Origin: {origin}\r\nVary: Origin\r\n"
        );
    }
}

/// A complete response, closing the connection.
fn response(status: &str, origin: Option<&str>, body: &str) -> Vec<u8> {
    let mut out = format!("HTTP/1.1 {status}\r\nCache-Control: no-store\r\nConnection: close\r\n");
    cors(&mut out, origin);
    if origin.is_some() {
        out.push_str(
            "Access-Control-Allow-Methods: GET, POST\r\nAccess-Control-Allow-Headers: Content-Type\r\n",
        );
    }
    let _ = write!(
        out,
        "Content-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    out.into_bytes()
}

/// What to do with a request: answer it, open the event stream for the
/// challenge it answered, or read a message's body and pass it on.
enum Answer {
    Reply(Vec<u8>),
    Events(String),
    Message(String),
}

async fn handle(state: Arc<State>, mut stream: TcpStream) {
    let peer = stream
        .peer_addr()
        .map_or(IpAddr::from([0, 0, 0, 0]), |a| a.ip());
    let (id, closed) = state.waiting.enter(peer);
    let head = tokio::select! {
        head = tokio::time::timeout(HEAD_TIMEOUT, read_head(&mut stream)) => head,
        _ = closed => return,
    };
    state.waiting.leave(id);
    let mut request = match head {
        Ok(Ok(request)) => request,
        Ok(Err(e)) => {
            tracing::debug!("bad request: {e:#}");
            return;
        }
        Err(_) => return,
    };
    let origin = request.headers.get("origin").cloned();
    let origin = origin.as_deref();
    let bytes = match answer(&state, &request, origin).await {
        Answer::Reply(bytes) => bytes,
        Answer::Events(challenge) => return events(&state, stream, origin, &challenge).await,
        Answer::Message(session) => {
            match tokio::time::timeout(BODY_TIMEOUT, read_body(&mut stream, &mut request)).await {
                Ok(Ok(())) => deliver(&state, &session, &request.body, origin).await,
                _ => return,
            }
        }
    };
    let _ = stream.write_all(&bytes).await;
}

/// Whether a request's `Origin` is an extension of a browser that reaches
/// tabdeputy through `tabdeputy serve`: Firefox (for Android) or Safari.
fn is_extension_origin(origin: &str) -> bool {
    ["moz-extension://", "safari-web-extension://"]
        .iter()
        .any(|scheme| origin.starts_with(scheme))
}

async fn answer(state: &State, request: &Request, origin: Option<&str>) -> Answer {
    let reply = |status: &str, body: &str| Answer::Reply(response(status, origin, body));
    let host = request.headers.get("host");
    if !host.is_some_and(|h| state.hosts.contains(h)) {
        return Answer::Reply(response("403 Forbidden", None, "not a loopback host"));
    }
    if let Some(o) = origin.filter(|o| !is_extension_origin(o)) {
        // Any web page can send these, so they stay out of the default log.
        tracing::debug!("refused a request from {o:?}: not an extension");
        return Answer::Reply(response("403 Forbidden", None, "not an extension"));
    }
    if request.method == "OPTIONS" {
        return reply("204 No Content", "");
    }
    // An add-on from before the handshake sends the code itself, to whatever
    // holds the port. It is told to update rather than that the code is wrong.
    if request.query.contains_key("code") {
        return reply(
            "426 Upgrade Required",
            "This tabdeputy no longer takes the pairing code itself: update the tabdeputy add-on.",
        );
    }
    let param = |name: &str| request.query.get(name).map_or("", String::as_str);

    match (request.method.as_str(), request.path.as_str()) {
        // The extension's nonce, answered with a challenge and the proof that
        // this is the tabdeputy that printed the code, not an app that took the
        // port while tabdeputy wasn't running.
        ("GET", "/hello") => {
            let nonce = param("nonce");
            if !is_nonce(nonce) {
                return reply("400 Bad Request", "nonce must be 16 to 64 hex digits");
            }
            let Some(challenge) = state.new_challenge(nonce) else {
                return reply("503 Service Unavailable", "no random numbers");
            };
            let proof = state.sign("tabdeputy serve", &[nonce, &challenge]);
            reply(
                "200 OK",
                &json!({ "challenge": challenge, "proof": proof }).to_string(),
            )
        }
        ("GET", "/events") => {
            let (challenge, nonce) = (param("challenge"), param("nonce"));
            if !state.challenge_is_ours(challenge, nonce) {
                return reply("401 Unauthorized", "no such challenge");
            }
            if !state.verify("tabdeputy add-on", &[challenge, nonce], param("proof")) {
                return reply("401 Unauthorized", "wrong proof of the pairing code");
            }
            if !state.first_answer(challenge) {
                return reply("401 Unauthorized", "challenge already answered");
            }
            state.heard.touch();
            Answer::Events(challenge.to_owned())
        }
        ("GET", "/status") => {
            if !state.in_session(param("session")).await {
                return reply("409 Conflict", "no such session");
            }
            state.heard.touch();
            reply(
                "200 OK",
                &json!({ "version": env!("TABDEPUTY_VERSION") }).to_string(),
            )
        }
        ("POST", "/msg") => {
            let session = param("session");
            if !state.in_session(session).await {
                return reply("409 Conflict", "no such session");
            }
            state.heard.touch();
            Answer::Message(session.to_owned())
        }
        _ => reply("404 Not Found", ""),
    }
}

/// Passes a message's body to the session's relay.
async fn deliver(state: &State, session: &str, body: &[u8], origin: Option<&str>) -> Vec<u8> {
    let Ok(message) = serde_json::from_slice::<Value>(body) else {
        return response("400 Bad Request", origin, "not JSON");
    };
    match &*state.current.lock().await {
        Some(s) if same_secret(&s.id, session) && s.to_host.send(message).is_ok() => {
            response("204 No Content", origin, "")
        }
        _ => response("409 Conflict", origin, "no such session"),
    }
}

/// One browser session: the event stream stays open until the browser goes,
/// another stream replaces it, or the relay ends. Its first event names the
/// session, with proof that it comes from the tabdeputy that gave out
/// `challenge`, in case another app took the port in between.
async fn events(state: &State, stream: TcpStream, origin: Option<&str>, challenge: &str) {
    let Some(id) = random_id() else {
        return;
    };
    let (to_host, incoming) = mpsc::unbounded_channel();
    let (outgoing, mut to_browser) = mpsc::unbounded_channel::<Value>();
    let (stop, mut stopped) = oneshot::channel();
    // Replacing the session drops the previous one's sender, which ends its
    // stream and, through its closed channel, its relay.
    *state.current.lock().await = Some(Session {
        id: id.clone(),
        to_host,
        _stop: stop,
    });

    let (mut from_client, mut to_client) = stream.into_split();
    let mut head = String::from(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\n",
    );
    cors(&mut head, origin);
    let session = json!({ "id": id, "proof": state.sign("tabdeputy session", &[challenge, &id]) });
    let _ = write!(head, "\r\nevent: session\ndata: {session}\n\n");
    if to_client.write_all(head.as_bytes()).await.is_ok() {
        (state.start)(BrowserLink {
            incoming,
            outgoing,
            max_message: None,
            heard: Some(Arc::clone(&state.heard)),
        });
        let mut keepalive = tokio::time::interval(KEEPALIVE);
        let mut scratch = [0u8; 256];
        loop {
            let chunk = tokio::select! {
                message = to_browser.recv() => match message {
                    Some(message) => format!("data: {message}\n\n"),
                    None => break,
                },
                _ = keepalive.tick() => ":\n\n".to_owned(),
                _ = &mut stopped => break,
                // The client sends nothing more on this connection: any read
                // that returns means it has gone.
                _ = from_client.read(&mut scratch) => break,
            };
            if to_client.write_all(chunk.as_bytes()).await.is_err() {
                break;
            }
        }
    }
    let mut current = state.current.lock().await;
    if current.as_ref().is_some_and(|s| s.id == id) {
        *current = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, BufReader};

    #[test]
    fn codes_compare_loosely_but_exactly() {
        assert!(same_code("abcd-efgh", "ABCDEFGH"));
        assert!(same_code("0O1I", "0011"));
        assert!(!same_code("ABCD-EFGH", "ABCDEFGJ"));
        assert!(!same_code("ABCD", "ABCDE"));
        assert!(!same_code("", "ABCD"));
    }

    #[test]
    fn generated_codes_are_long_and_grouped() {
        let code = generate_code().unwrap();
        assert_eq!(normalize(&code).len(), CODE_CHARS);
        assert_eq!(code.split('-').count(), 6);
        assert_ne!(code, generate_code().unwrap());
    }

    #[tokio::test]
    async fn reads_a_request_with_its_body() {
        let raw = b"POST /msg?session=x HTTP/1.1\r\nHost: 127.0.0.1:1\r\nContent-Length: 7\r\n\r\n{\"a\":1}";
        let mut reader = &raw[..];
        let mut request = read_head(&mut reader).await.unwrap();
        read_body(&mut reader, &mut request).await.unwrap();
        assert_eq!(request.method, "POST");
        assert_eq!(request.path, "/msg");
        assert_eq!(request.query["session"], "x");
        assert_eq!(request.headers["host"], "127.0.0.1:1");
        assert_eq!(request.body, b"{\"a\":1}");
    }

    #[tokio::test]
    async fn reads_a_body_longer_than_the_first_read_and_refuses_a_short_one() {
        let body = vec![b'x'; 10_000];
        let mut raw = format!(
            "POST /msg HTTP/1.1\r\nContent-Length: {}\r\n\r\n",
            body.len()
        )
        .into_bytes();
        raw.extend_from_slice(&body);
        let read = |raw: Vec<u8>| async move {
            let mut reader = &raw[..];
            let mut request = read_head(&mut reader).await?;
            read_body(&mut reader, &mut request)
                .await
                .map(|()| request.body)
        };
        assert_eq!(read(raw.clone()).await.unwrap(), body);
        raw.pop();
        assert!(read(raw).await.is_err());
    }

    const CODE: &str = "TEST-CODE";
    const NONCE: &str = "00112233445566778899aabbccddeeff";

    /// A proof as both sides make it: HMAC-SHA256 keyed with the code, over
    /// the label, the port and the parts.
    fn mac(label: &str, port: u16, parts: &[&str]) -> String {
        use hmac::{KeyInit, Mac};
        let mut mac =
            hmac::Hmac::<sha2::Sha256>::new_from_slice(normalize(CODE).as_bytes()).unwrap();
        mac.update(format!("{label}|{port}|{}", parts.join("|")).as_bytes());
        hex(&mac.finalize().into_bytes())
    }

    /// A server whose sessions echo every message back.
    async fn echo_server() -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(serve(listener, CODE, |mut link: BrowserLink| {
            tokio::spawn(async move {
                while let Some(message) = link.incoming.recv().await {
                    let _ = link.outgoing.send(json!({ "echo": message }));
                }
            });
        }));
        port
    }

    async fn send(port: u16, request: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut out = String::new();
        stream.read_to_string(&mut out).await.unwrap();
        out
    }

    fn get(port: u16, target: &str) -> String {
        format!(
            "GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: moz-extension://abc\r\n\r\n"
        )
    }

    fn post(port: u16, session: &str, body: &str) -> String {
        format!(
            "POST /msg?session={session} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\
             Origin: moz-extension://abc\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
    }

    /// Asks for a challenge with `nonce`: the challenge and the server's proof.
    async fn hello(port: u16, nonce: &str) -> (String, String) {
        let reply = send(port, &get(port, &format!("/hello?nonce={nonce}"))).await;
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
        let body: Value = serde_json::from_str(reply.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        (
            body["challenge"].as_str().unwrap().to_owned(),
            body["proof"].as_str().unwrap().to_owned(),
        )
    }

    fn events_request(port: u16, challenge: &str, proof: &str) -> String {
        get(
            port,
            &format!("/events?nonce={NONCE}&challenge={challenge}&proof={proof}"),
        )
    }

    /// Opens an event stream as the extension does, checks the server's
    /// proof of its session, and returns the stream with the session id.
    async fn open_events(port: u16) -> (BufReader<TcpStream>, String) {
        let (challenge, _) = hello(port, NONCE).await;
        let proof = mac("tabdeputy add-on", port, &[&challenge, NONCE]);
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let request = events_request(port, &challenge, &proof);
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut reader = BufReader::new(stream);
        let session: Value = serde_json::from_str(&next_data(&mut reader).await.unwrap()).unwrap();
        let id = session["id"].as_str().unwrap().to_owned();
        assert_eq!(
            session["proof"],
            mac("tabdeputy session", port, &[&challenge, &id])
        );
        (reader, id)
    }

    async fn next_data(reader: &mut BufReader<TcpStream>) -> Option<String> {
        let mut line = String::new();
        loop {
            line.clear();
            if reader.read_line(&mut line).await.unwrap() == 0 {
                return None;
            }
            if let Some(data) = line.strip_prefix("data: ") {
                return Some(data.trim().to_owned());
            }
        }
    }

    /// The same vector is in background-serve.test.mts, so the two sides
    /// can't drift apart while each passes its own tests.
    #[test]
    fn proofs_match_the_extensions() {
        let made = proof(
            &normalize(CODE),
            "47390",
            "tabdeputy serve",
            &[&"ab".repeat(16), &"cd".repeat(56)],
        );
        assert_eq!(
            hex(&made.finalize().into_bytes()),
            "c3b09b337b3f2c4c6e82b737513e7cd6cbeee1f64269f722da07d856f4416423"
        );
    }

    #[tokio::test]
    async fn the_server_proves_it_knows_the_code_on_this_port() {
        let port = echo_server().await;
        let (challenge, proof) = hello(port, NONCE).await;
        assert_eq!(
            challenge.len(),
            112,
            "the length background-serve.ts expects"
        );
        assert_eq!(proof, mac("tabdeputy serve", port, &[NONCE, &challenge]));
        assert_ne!(
            proof,
            mac("tabdeputy serve", port + 1, &[NONCE, &challenge]),
            "a proof relayed from another port doesn't pass"
        );
        let (again, _) = hello(port, NONCE).await;
        assert_ne!(challenge, again, "every challenge is new");
    }

    #[tokio::test]
    async fn a_stream_needs_a_proof_over_a_challenge_answered_once() {
        let port = echo_server().await;
        let (challenge, _) = hello(port, NONCE).await;
        let wrong = mac("tabdeputy add-on", port, &[&challenge, "other"]);
        let reply = send(port, &events_request(port, &challenge, &wrong)).await;
        assert!(reply.starts_with("HTTP/1.1 401"), "{reply}");

        let right = mac("tabdeputy add-on", port, &[&challenge, NONCE]);
        let (_stream, first) = {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            stream
                .write_all(events_request(port, &challenge, &right).as_bytes())
                .await
                .unwrap();
            let mut reader = BufReader::new(stream);
            let first = next_data(&mut reader).await;
            (reader, first)
        };
        assert!(first.is_some(), "the right proof opens the stream");
        let reply = send(port, &events_request(port, &challenge, &right)).await;
        assert!(reply.starts_with("HTTP/1.1 401"), "and only once: {reply}");

        let made_up = "0".repeat(112);
        let proof = mac("tabdeputy add-on", port, &[&made_up, NONCE]);
        let reply = send(port, &events_request(port, &made_up, &proof)).await;
        assert!(reply.starts_with("HTTP/1.1 401"), "{reply}");
    }

    #[tokio::test]
    async fn asking_for_many_challenges_pushes_none_out() {
        let port = echo_server().await;
        let (challenge, _) = hello(port, NONCE).await;
        for _ in 0..100 {
            hello(port, "ffffffffffffffffffffffffffffffff").await;
        }
        let proof = mac("tabdeputy add-on", port, &[&challenge, NONCE]);
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream
            .write_all(events_request(port, &challenge, &proof).as_bytes())
            .await
            .unwrap();
        assert!(next_data(&mut BufReader::new(stream)).await.is_some());
    }

    #[tokio::test]
    async fn the_code_itself_is_never_accepted() {
        let port = echo_server().await;
        let reply = send(port, &get(port, &format!("/status?code={CODE}"))).await;
        assert!(reply.starts_with("HTTP/1.1 426"), "{reply}");
        let reply = send(port, &get(port, &format!("/events?code={CODE}"))).await;
        assert!(reply.starts_with("HTTP/1.1 426"), "{reply}");
    }

    #[tokio::test]
    async fn relays_both_ways_over_a_session() {
        let port = echo_server().await;
        let (mut events, session) = open_events(port).await;
        let reply = send(port, &post(port, &session, r#"{"a":1}"#)).await;
        assert!(reply.starts_with("HTTP/1.1 204"), "{reply}");
        assert!(reply.contains("Access-Control-Allow-Origin: moz-extension://abc"));
        assert_eq!(next_data(&mut events).await.unwrap(), r#"{"echo":{"a":1}}"#);
    }

    #[tokio::test]
    async fn a_message_for_another_session_is_refused_before_its_body() {
        let port = echo_server().await;
        let (_events, _session) = open_events(port).await;
        // A huge body that never comes: the answer must not wait for it.
        let request = format!(
            "POST /msg?session=guess HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\
             Origin: moz-extension://abc\r\nContent-Length: 60000000\r\n\r\n"
        );
        let reply = tokio::time::timeout(Duration::from_secs(2), send(port, &request))
            .await
            .expect("answered without reading the body");
        assert!(reply.starts_with("HTTP/1.1 409"), "{reply}");
    }

    #[tokio::test]
    async fn refuses_a_web_page_and_a_foreign_host() {
        let port = echo_server().await;
        let from_page = format!(
            "GET /hello?nonce=n HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\n\r\n"
        );
        assert!(send(port, &from_page).await.starts_with("HTTP/1.1 403"));

        let rebound = format!("GET /hello?nonce=n HTTP/1.1\r\nHost: evil.example:{port}\r\n\r\n");
        assert!(send(port, &rebound).await.starts_with("HTTP/1.1 403"));
    }

    #[test]
    fn a_flood_from_one_address_closes_only_its_own() {
        let room = WaitingRoom::new(4);
        let (agent, phone) = ([10, 0, 0, 2].into(), [10, 0, 0, 9].into());
        let (_, mut agent_closed) = room.enter(agent);
        let mut flood = Vec::new();
        for _ in 0..20 {
            flood.push(room.enter(phone).1);
        }
        assert!(
            agent_closed.try_recv().is_err(),
            "the agent's connection stays"
        );
        let closed = flood
            .iter_mut()
            .map(|c| c.try_recv().is_ok())
            .filter(|closed| *closed)
            .count();
        assert_eq!(closed, 17, "the flood's oldest went, leaving three");
        assert!(flood[0].try_recv().is_err(), "already counted");
        let (_, mut newest) = room.enter(phone);
        assert!(newest.try_recv().is_err());
        assert!(agent_closed.try_recv().is_err());
    }

    #[tokio::test]
    async fn idle_connections_make_room_for_the_extension() {
        let port = echo_server().await;
        let mut idle = Vec::new();
        for _ in 0..MAX_WAITING * 2 {
            idle.push(TcpStream::connect(("127.0.0.1", port)).await.unwrap());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        let opened = tokio::time::timeout(Duration::from_secs(2), open_events(port)).await;
        assert!(opened.is_ok(), "the extension still gets in");
        let mut buf = [0u8; 1];
        let read = tokio::time::timeout(Duration::from_secs(2), idle[0].read(&mut buf)).await;
        assert!(
            matches!(read, Ok(Ok(0) | Err(_))),
            "the oldest idle one was closed"
        );
    }

    #[tokio::test]
    async fn accepts_a_safari_extension() {
        let port = echo_server().await;
        let hello = format!(
            "GET /hello?nonce={} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: safari-web-extension://abc\r\n\r\n",
            "ab".repeat(16)
        );
        let reply = send(port, &hello).await;
        assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
        assert!(reply.contains("Access-Control-Allow-Origin: safari-web-extension://abc"));
    }

    #[tokio::test]
    async fn a_request_in_the_session_counts_as_hearing_from_the_extension() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (links, mut link) = mpsc::unbounded_channel();
        tokio::spawn(serve(listener, CODE, move |link: BrowserLink| {
            let _ = links.send(link);
        }));
        let (_events, session) = open_events(port).await;
        // Held, as a relay would, so the session lasts.
        let link = link.recv().await.unwrap();
        let heard = link.heard.clone().expect("a serve link tracks it");
        heard.set_last(
            std::time::Instant::now()
                .checked_sub(Duration::from_secs(60))
                .unwrap(),
        );

        assert!(
            send(port, &get(port, "/status?session=guess"))
                .await
                .starts_with("HTTP/1.1 409")
        );
        assert!(
            heard.quiet_for() > Duration::from_secs(30),
            "a wrong session says nothing"
        );

        let status = send(port, &get(port, &format!("/status?session={session}"))).await;
        assert!(status.starts_with("HTTP/1.1 200"), "{status}");
        assert!(heard.quiet_for() < Duration::from_secs(1));
    }

    #[tokio::test]
    async fn a_new_stream_replaces_the_old_session() {
        let port = echo_server().await;
        let (mut first, old) = open_events(port).await;
        let (_second, new) = open_events(port).await;
        assert_ne!(old, new);
        assert_eq!(next_data(&mut first).await, None, "the old stream ends");
        let reply = send(port, &post(port, &old, "{}")).await;
        assert!(reply.starts_with("HTTP/1.1 409"), "{reply}");
    }
}
