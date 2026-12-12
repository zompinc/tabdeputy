//! `tabhand serve`: the host for a browser without native messaging, which
//! today means Firefox for Android. It runs on the same device (in Termux) and
//! listens on 127.0.0.1. The extension keeps a server-sent event stream open
//! (`GET /events`) for messages from tabhand, and sends its own with
//! `POST /msg`. It is not a WebSocket because Firefox for Android upgrades a
//! WebSocket to localhost to TLS (see `docs/design.md`).
//!
//! Any app on the device can reach a port on 127.0.0.1, so every request must
//! carry the pairing code the user copied into tabhand's options. Before the
//! code is even checked, a request is refused if its `Host` is not loopback (a
//! web page using DNS rebinding) or its `Origin` is not an extension.

use std::{collections::HashMap, fmt::Write as _, sync::Arc, time::Duration};

use anyhow::{Context, Result};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Mutex, mpsc, oneshot},
};

use crate::{
    host::{self, BrowserLink},
    paths,
    protocol::MAX_FRAME,
};

/// The port tabhand's options suggest. Any free port works, as long as both
/// sides use the same one.
pub const DEFAULT_PORT: u16 = 47_390;

/// How long a client has to send a request's headers.
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
/// The most a request's headers may take up.
const MAX_HEAD: usize = 16 * 1024;
/// How often the event stream sends a comment, so a dead connection is noticed.
const KEEPALIVE: Duration = Duration::from_secs(15);

/// Runs `tabhand serve` until it is stopped.
///
/// # Errors
///
/// When the pairing code cannot be read or saved, or the port is taken.
pub async fn run(port: u16, new_code: bool) -> Result<()> {
    let code = pairing_code(new_code)?;
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .with_context(|| format!("listening on 127.0.0.1:{port}"))?;
    println!(
        "tabhand {} is listening on 127.0.0.1:{port}.",
        env!("TABHAND_VERSION")
    );
    println!("Pairing code: {code}");
    println!("In Firefox, open tabhand's options and enter this port and code.");
    serve(listener, &code, |link| {
        tokio::spawn(async move {
            if let Err(e) = host::relay(link).await {
                tracing::warn!("browser session ended: {e:#}");
            }
        });
    })
    .await
}

/// The saved pairing code, or a new one when there is none or `new` asks.
fn pairing_code(new: bool) -> Result<String> {
    let dir = paths::data_dir()?;
    paths::create_private_dir(&dir)?;
    let file = dir.join("pairing-code");
    if !new
        && let Ok(saved) = std::fs::read_to_string(&file)
        && normalize(saved.trim()).len() == CODE_CHARS
    {
        return Ok(saved.trim().to_owned());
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

fn generate_code() -> Result<String> {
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
fn normalize(code: &str) -> String {
    code.chars()
        .filter(|c| !matches!(c, '-' | ' ' | '_'))
        .map(|c| match c.to_ascii_uppercase() {
            'O' => '0',
            'I' | 'L' => '1',
            c => c,
        })
        .collect()
}

/// Compares in time that depends only on the lengths, so the code can't be
/// guessed a character at a time by timing.
fn same_code(a: &str, b: &str) -> bool {
    let (a, b) = (normalize(a), normalize(b));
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

struct State<F> {
    code: String,
    port: u16,
    current: Mutex<Option<Session>>,
    start: F,
}

/// Serves on `listener`, handing each browser session to `start`.
async fn serve<F>(listener: TcpListener, code: &str, start: F) -> Result<()>
where
    F: Fn(BrowserLink) + Send + Sync + 'static,
{
    let state = Arc::new(State {
        code: code.to_owned(),
        port: listener.local_addr()?.port(),
        current: Mutex::new(None),
        start,
    });
    loop {
        let (stream, _) = listener.accept().await.context("accepting a connection")?;
        tokio::spawn(handle(Arc::clone(&state), stream));
    }
}

#[derive(Debug)]
struct Request {
    method: String,
    path: String,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn read_request<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Request> {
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
    let mut body = buf[head_end + 4..].to_vec();
    if body.len() < length {
        let start = body.len();
        body.resize(length, 0);
        reader.read_exact(&mut body[start..]).await?;
    }
    body.truncate(length);
    Ok(Request {
        method,
        path: path.to_owned(),
        query,
        headers,
        body,
    })
}

/// A complete response, closing the connection.
fn response(status: &str, origin: Option<&str>, body: &str) -> Vec<u8> {
    let mut out = format!("HTTP/1.1 {status}\r\nCache-Control: no-store\r\nConnection: close\r\n");
    if let Some(origin) = origin {
        let _ = write!(
            out,
            "Access-Control-Allow-Origin: {origin}\r\nVary: Origin\r\n\
             Access-Control-Allow-Methods: GET, POST\r\nAccess-Control-Allow-Headers: Content-Type\r\n"
        );
    }
    let _ = write!(
        out,
        "Content-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    out.into_bytes()
}

async fn handle<F>(state: Arc<State<F>>, mut stream: TcpStream)
where
    F: Fn(BrowserLink) + Send + Sync + 'static,
{
    let request = match tokio::time::timeout(HEAD_TIMEOUT, read_request(&mut stream)).await {
        Ok(Ok(request)) => request,
        Ok(Err(e)) => {
            tracing::debug!("bad request: {e:#}");
            return;
        }
        Err(_) => return,
    };
    let origin = request.headers.get("origin").map(String::as_str);
    let reply = |status: &str, body: &str| response(status, origin, body);

    let host = request.headers.get("host").map(String::as_str);
    let port = state.port;
    let loopback = [
        format!("127.0.0.1:{port}"),
        format!("localhost:{port}"),
        format!("[::1]:{port}"),
    ];
    if !host.is_some_and(|h| loopback.iter().any(|l| l == h)) {
        let _ = stream
            .write_all(&response("403 Forbidden", None, "not a loopback host"))
            .await;
        return;
    }
    if origin.is_some_and(|o| !o.starts_with("moz-extension://")) {
        let _ = stream
            .write_all(&response("403 Forbidden", None, "not an extension"))
            .await;
        return;
    }
    if request.method == "OPTIONS" {
        let _ = stream.write_all(&reply("204 No Content", "")).await;
        return;
    }
    let code = request.query.get("code").map_or("", String::as_str);
    if !same_code(code, &state.code) {
        let _ = stream
            .write_all(&reply("401 Unauthorized", "wrong pairing code"))
            .await;
        return;
    }

    match (request.method.as_str(), request.path.as_str()) {
        ("GET", "/status") => {
            let body = json!({ "version": env!("TABHAND_VERSION") }).to_string();
            let _ = stream.write_all(&reply("200 OK", &body)).await;
        }
        ("GET", "/events") => events(&state, stream, origin).await,
        ("POST", "/msg") => {
            let session = request.query.get("session").map_or("", String::as_str);
            let sent = match serde_json::from_slice::<Value>(&request.body) {
                Err(_) => Err("400 Bad Request"),
                Ok(message) => match &*state.current.lock().await {
                    Some(s) if s.id == session => {
                        s.to_host.send(message).map_err(|_| "409 Conflict")
                    }
                    _ => Err("409 Conflict"),
                },
            };
            let bytes = match sent {
                Ok(()) => reply("204 No Content", ""),
                Err(status) => reply(status, "no such session"),
            };
            let _ = stream.write_all(&bytes).await;
        }
        _ => {
            let _ = stream.write_all(&reply("404 Not Found", "")).await;
        }
    }
}

/// One browser session: the event stream stays open until the browser goes,
/// another stream replaces it, or the relay ends.
async fn events<F>(state: &State<F>, stream: TcpStream, origin: Option<&str>)
where
    F: Fn(BrowserLink) + Send + Sync + 'static,
{
    let mut id_bytes = [0u8; 16];
    if getrandom::fill(&mut id_bytes).is_err() {
        return;
    }
    let id = id_bytes.iter().fold(String::new(), |mut id, b| {
        let _ = write!(id, "{b:02x}");
        id
    });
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
    if let Some(origin) = origin {
        let _ = write!(
            head,
            "Access-Control-Allow-Origin: {origin}\r\nVary: Origin\r\n"
        );
    }
    let _ = write!(head, "\r\nevent: session\ndata: {id}\n\n");
    if to_client.write_all(head.as_bytes()).await.is_ok() {
        (state.start)(BrowserLink {
            incoming,
            outgoing,
            max_message: None,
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
        assert!(same_code("ABCD-EFGH", "abcdefgh"));
        assert!(same_code("0O1I", "0011"));
        assert!(!same_code("ABCD-EFGH", "ABCD-EFGJ"));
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
        let raw = b"POST /msg?code=AB-CD&session=x HTTP/1.1\r\nHost: 127.0.0.1:1\r\nContent-Length: 7\r\n\r\n{\"a\":1}";
        let request = read_request(&mut &raw[..]).await.unwrap();
        assert_eq!(request.method, "POST");
        assert_eq!(request.path, "/msg");
        assert_eq!(request.query["code"], "AB-CD");
        assert_eq!(request.headers["host"], "127.0.0.1:1");
        assert_eq!(request.body, b"{\"a\":1}");
    }

    const CODE: &str = "TEST-CODE";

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

    fn post(port: u16, code: &str, session: &str, body: &str) -> String {
        format!(
            "POST /msg?code={code}&session={session} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\
             Origin: moz-extension://abc\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
    }

    /// Opens an event stream and returns it with its session id.
    async fn open_events(port: u16) -> (BufReader<TcpStream>, String) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let request = format!(
            "GET /events?code={CODE} HTTP/1.1\r\nHost: localhost:{port}\r\nOrigin: moz-extension://abc\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        loop {
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            if let Some(id) = line.strip_prefix("data: ") {
                return (reader, id.trim().to_owned());
            }
        }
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

    #[tokio::test]
    async fn relays_both_ways_over_a_session() {
        let port = echo_server().await;
        let (mut events, session) = open_events(port).await;
        let reply = send(port, &post(port, CODE, &session, r#"{"a":1}"#)).await;
        assert!(reply.starts_with("HTTP/1.1 204"), "{reply}");
        assert!(reply.contains("Access-Control-Allow-Origin: moz-extension://abc"));
        assert_eq!(next_data(&mut events).await.unwrap(), r#"{"echo":{"a":1}}"#);
    }

    #[tokio::test]
    async fn refuses_a_wrong_code_a_web_page_and_a_foreign_host() {
        let port = echo_server().await;
        let (_events, session) = open_events(port).await;
        let reply = send(port, &post(port, "WRONG-CODE", &session, "{}")).await;
        assert!(reply.starts_with("HTTP/1.1 401"), "{reply}");

        let from_page = format!(
            "GET /status?code={CODE} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\n\r\n"
        );
        assert!(send(port, &from_page).await.starts_with("HTTP/1.1 403"));

        let rebound =
            format!("GET /status?code={CODE} HTTP/1.1\r\nHost: evil.example:{port}\r\n\r\n");
        assert!(send(port, &rebound).await.starts_with("HTTP/1.1 403"));

        let status = format!("GET /status?code={CODE} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n");
        assert!(send(port, &status).await.starts_with("HTTP/1.1 200"));
    }

    #[tokio::test]
    async fn a_new_stream_replaces_the_old_session() {
        let port = echo_server().await;
        let (mut first, old) = open_events(port).await;
        let (_second, new) = open_events(port).await;
        assert_ne!(old, new);
        assert_eq!(next_data(&mut first).await, None, "the old stream ends");
        let reply = send(port, &post(port, CODE, &old, "{}")).await;
        assert!(reply.starts_with("HTTP/1.1 409"), "{reply}");
    }
}
