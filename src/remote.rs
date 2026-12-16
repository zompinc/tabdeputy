//! `tabdeputy remote`: MCP over stdio for the agent, relayed to the tabdeputy app
//! or `tabdeputy serve --mcp` on another device over HTTPS. MCP clients can't
//! be told to trust a self-signed certificate, so this connects for them,
//! trusting only the certificate whose fingerprint the user copied
//! (src/tls.rs).
//!
//! Each message the client writes on stdin is sent as its own `POST /mcp`
//! (MCP's Streamable HTTP transport), on its own connection, so a long tool
//! call doesn't hold up the others; TLS session tickets keep the handshakes
//! short. Whatever comes back, as JSON or a server-sent event stream, is
//! written to stdout. tabdeputy's server sends nothing unasked, so there is no
//! `GET` stream for messages outside a request.

use std::{sync::Arc, time::Duration};

use anyhow::{Context, Result, bail};
use bytes::Bytes;
use http::{Request, StatusCode, header};
use http_body_util::{BodyExt, Empty, Full};
use hyper::body::Incoming;
use hyper_util::rt::TokioIo;
use rustls::pki_types::ServerName;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
    sync::{Mutex, mpsc},
};
use tokio_rustls::{TlsConnector, client::TlsStream};

use crate::{mcp_http, tls};

/// The most a reply from the device may hold. A tool's reply with a
/// screenshot is a few megabytes.
const MAX_REPLY: usize = 64 * 1024 * 1024;
/// How long connecting, with the TLS handshake, may take.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// The header that names the MCP session, from the reply to `initialize` on.
const SESSION: &str = "mcp-session-id";
/// The header that names the protocol version agreed in `initialize`.
const PROTOCOL: &str = "mcp-protocol-version";

/// Relays MCP between stdio and the device at `address` until stdin closes,
/// with the token from `TABDEPUTY_TOKEN`.
///
/// # Errors
///
/// When the token, address or fingerprint is missing or can't be read, or
/// the device can't be reached or isn't the one the fingerprint names.
pub async fn run(address: &str, fingerprint: &str) -> Result<()> {
    let token = std::env::var("TABDEPUTY_TOKEN").context(
        "set TABDEPUTY_TOKEN to the token the tabdeputy app or `tabdeputy serve` shows \
         (claude mcp add -e TABDEPUTY_TOKEN=<token> ...)",
    )?;
    let pin = tls::parse_fingerprint(fingerprint)?;
    let (host, port) = split_address(address)?;
    let remote = Arc::new(Remote {
        server_name: ServerName::try_from(host.clone())
            .with_context(|| format!("{host} is not an address or host name"))?,
        authority: if host.contains(':') {
            format!("[{host}]:{port}")
        } else {
            format!("{host}:{port}")
        },
        host,
        port,
        connector: TlsConnector::from(Arc::new(tls::client_config(pin))),
        token: format!("Bearer {}", token.trim()),
        session: Mutex::new(None),
        protocol: Mutex::new(None),
    });
    // Fail now, with the reason, rather than on the client's first message.
    remote.connect().await?;

    let (out, mut lines) = mpsc::unbounded_channel::<String>();
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(line) = lines.recv().await {
            if stdout.write_all(line.as_bytes()).await.is_err()
                || stdout.write_all(b"\n").await.is_err()
                || stdout.flush().await.is_err()
            {
                break;
            }
        }
    });

    let mut stdin = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = stdin.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let message: Value = match serde_json::from_str(&line) {
            Ok(message) => message,
            Err(e) => {
                tracing::warn!("ignored a message that isn't JSON: {e}");
                continue;
            }
        };
        // `initialize` names the session every later message needs, so it
        // is sent alone; the client sends nothing else until it is answered.
        if message["method"] == "initialize" {
            remote.relay(message, &out).await;
        } else {
            let (remote, out) = (Arc::clone(&remote), out.clone());
            tokio::spawn(async move { remote.relay(message, &out).await });
        }
    }
    remote.end_session().await;
    drop(out);
    let _ = writer.await;
    Ok(())
}

/// `host` and `port` from `host`, `host:port`, `[v6]` or `[v6]:port`.
fn split_address(address: &str) -> Result<(String, u16)> {
    let address = address.trim();
    let (host, port) = if let Some(rest) = address.strip_prefix('[') {
        let (host, rest) = rest
            .split_once(']')
            .with_context(|| format!("{address} has no closing ]"))?;
        (host, rest.strip_prefix(':'))
    } else if address.matches(':').count() == 1 {
        let (host, port) = address.split_once(':').expect("one colon");
        (host, Some(port))
    } else {
        (address, None)
    };
    if host.is_empty() {
        bail!("give the device's address, such as 192.168.1.51");
    }
    let port = match port {
        Some(port) => port
            .parse()
            .with_context(|| format!("{port} is not a port number"))?,
        None => mcp_http::DEFAULT_PORT,
    };
    Ok((host.to_owned(), port))
}

struct Remote {
    host: String,
    port: u16,
    /// `host:port` for the `Host` header.
    authority: String,
    server_name: ServerName<'static>,
    connector: TlsConnector,
    /// `Bearer <token>`.
    token: String,
    session: Mutex<Option<String>>,
    protocol: Mutex<Option<String>>,
}

impl Remote {
    /// A new TLS connection to the device.
    async fn connect(&self) -> Result<TlsStream<TcpStream>> {
        let target = format!("{}:{}", self.host, self.port);
        let attempt = async {
            let tcp = TcpStream::connect((self.host.as_str(), self.port))
                .await
                .with_context(|| {
                    format!(
                        "connecting to {target}; is tabdeputy running there, with agents \
                         allowed to connect?"
                    )
                })?;
            self.connector
                .connect(self.server_name.clone(), tcp)
                .await
                .map_err(|e| {
                    if is_wrong_certificate(&e) {
                        anyhow::anyhow!(
                            "{target} is not the device whose fingerprint was given: its \
                             certificate differs. Check the fingerprint the tabdeputy app shows; \
                             if it matches, something on the network is standing in for the \
                             device."
                        )
                    } else {
                        anyhow::Error::new(e).context(format!(
                            "starting TLS with {target}; is its tabdeputy recent enough to encrypt connections?"
                        ))
                    }
                })
        };
        tokio::time::timeout(CONNECT_TIMEOUT, attempt)
            .await
            .with_context(|| format!("connecting to {target} took too long"))?
    }

    /// Sends one request over a new connection.
    async fn send<B>(&self, request: Request<B>) -> Result<http::Response<Incoming>>
    where
        B: hyper::body::Body + Send + 'static,
        B::Data: Send,
        B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
    {
        let stream = self.connect().await?;
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .context("starting HTTP")?;
        tokio::spawn(async move {
            if let Err(e) = connection.await {
                tracing::debug!("connection to the device ended: {e}");
            }
        });
        Ok(sender.send_request(request).await?)
    }

    /// The request headers every message carries.
    async fn request(&self, method: http::Method) -> http::request::Builder {
        let mut builder = Request::builder()
            .method(method)
            .uri("/mcp")
            .header(header::HOST, &self.authority)
            .header(header::AUTHORIZATION, &self.token);
        if let Some(session) = self.session.lock().await.as_deref() {
            builder = builder.header(SESSION, session);
        }
        if let Some(protocol) = self.protocol.lock().await.as_deref() {
            builder = builder.header(PROTOCOL, protocol);
        }
        builder
    }

    /// Sends `message` and writes what comes back to `out`. A request the
    /// device doesn't answer gets an error reply, so the client isn't left
    /// waiting.
    async fn relay(&self, message: Value, out: &mpsc::UnboundedSender<String>) {
        let id = message.get("id").cloned();
        if let Err(e) = self.post(&message, out).await {
            tracing::warn!("{e:#}");
            if let Some(id) = id {
                let reply = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32000, "message": format!("{e:#}") },
                });
                let _ = out.send(reply.to_string());
            }
        }
    }

    async fn post(&self, message: &Value, out: &mpsc::UnboundedSender<String>) -> Result<()> {
        let request = self
            .request(http::Method::POST)
            .await
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .body(Full::new(Bytes::from(message.to_string())))?;
        let response = self.send(request).await?;
        let status = response.status();
        if !status.is_success() {
            let text = http_body_util::Limited::new(response.into_body(), 64 * 1024)
                .collect()
                .await
                .map_err(|e| anyhow::anyhow!("reading the device's refusal: {e}"))?
                .to_bytes();
            let text = String::from_utf8_lossy(&text);
            if status == StatusCode::NOT_FOUND && self.session.lock().await.is_some() {
                bail!(
                    "the device no longer knows this session (was tabdeputy restarted there?): \
                     restart this MCP server"
                );
            }
            bail!("the device refused: {status}: {}", text.trim());
        }
        if message["method"] == "initialize"
            && let Some(session) = response.headers().get(SESSION)
        {
            *self.session.lock().await = Some(session.to_str()?.to_owned());
        }
        let events = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.starts_with("text/event-stream"));
        let mut body = response.into_body();
        if !events {
            let bytes = http_body_util::Limited::new(body, MAX_REPLY)
                .collect()
                .await
                .map_err(|e| anyhow::anyhow!("reading the device's reply: {e}"))?
                .to_bytes();
            if !bytes.is_empty() {
                self.forward(&bytes, out).await;
            }
            return Ok(());
        }
        let mut buffer = Vec::new();
        // How far `buffer` has been searched for the end of an event, so a
        // large event arriving in small pieces is searched once.
        let mut searched = 0;
        while let Some(frame) = body.frame().await {
            if let Ok(data) = frame?.into_data() {
                buffer.extend_from_slice(&data);
                if buffer.len() > MAX_REPLY {
                    bail!("the device sent a message over {MAX_REPLY} bytes");
                }
                while let Some((event, used)) = next_event(&buffer, searched) {
                    if !event.is_empty() {
                        self.forward(&event, out).await;
                    }
                    buffer.drain(..used);
                    searched = 0;
                }
                searched = buffer.len();
            }
        }
        Ok(())
    }

    /// Writes one message from the device to `out`, on one line.
    async fn forward(&self, json: &[u8], out: &mpsc::UnboundedSender<String>) {
        let Ok(message) = serde_json::from_slice::<Value>(json) else {
            tracing::warn!("the device sent something that isn't JSON");
            return;
        };
        if let Some(version) = message["result"]["protocolVersion"].as_str()
            && message["result"]["serverInfo"].is_object()
        {
            *self.protocol.lock().await = Some(version.to_owned());
        }
        let _ = out.send(message.to_string());
    }

    /// Tells the device the session is over, so it can let go of it.
    async fn end_session(&self) {
        if self.session.lock().await.is_none() {
            return;
        }
        let Ok(request) = self
            .request(http::Method::DELETE)
            .await
            .body(Empty::<Bytes>::new())
        else {
            return;
        };
        let _ = tokio::time::timeout(CONNECT_TIMEOUT, self.send(request)).await;
    }
}

/// Whether a TLS failure was the certificate not matching the fingerprint.
fn is_wrong_certificate(error: &std::io::Error) -> bool {
    error
        .get_ref()
        .and_then(|e| e.downcast_ref::<rustls::Error>())
        .is_some_and(|e| matches!(e, rustls::Error::InvalidCertificate(_)))
}

/// The data of the first complete server-sent event in `buffer`, and how many
/// bytes it took up. Comments and fields other than `data` are skipped.
/// `searched` bytes were already searched without finding an event's end.
fn next_event(buffer: &[u8], searched: usize) -> Option<(Vec<u8>, usize)> {
    // An event's end may straddle what was searched before.
    let from = searched.saturating_sub(3);
    let (end, gap) = buffer[from..]
        .windows(2)
        .enumerate()
        .find_map(|(i, pair)| {
            let at = from + i;
            match pair {
                b"\r\n" if buffer[at + 2..].starts_with(b"\r\n") => Some((at, 4)),
                b"\n\n" | b"\r\r" => Some((at, 2)),
                _ => None,
            }
        })?;
    let text = String::from_utf8_lossy(&buffer[..end]);
    let data = text
        .lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(|data| data.strip_prefix(' ').unwrap_or(data))
        .collect::<Vec<_>>()
        .join("\n");
    Some((data.into_bytes(), end + gap))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_addresses_with_and_without_a_port() {
        let split = |a| split_address(a).unwrap();
        assert_eq!(split("192.168.1.51"), ("192.168.1.51".to_owned(), 47_391));
        assert_eq!(
            split("192.168.1.51:5000"),
            ("192.168.1.51".to_owned(), 5000)
        );
        assert_eq!(split("phone.example"), ("phone.example".to_owned(), 47_391));
        assert_eq!(split("[fd7a::1]:8"), ("fd7a::1".to_owned(), 8));
        assert_eq!(split("[fd7a::1]"), ("fd7a::1".to_owned(), 47_391));
        assert_eq!(split("fd7a::1"), ("fd7a::1".to_owned(), 47_391));
        assert!(split_address("").is_err());
        assert!(split_address("host:port").is_err());
    }

    #[test]
    fn reads_server_sent_events() {
        let stream =
            b"data: \nid: 0\nretry: 3000\n\ndata: {\"id\":1}\n\n: keepalive\n\ndata: {\"id\"";
        let (first, used) = next_event(stream, 0).unwrap();
        assert_eq!(first, b"");
        let rest = &stream[used..];
        let (second, used2) = next_event(rest, 0).unwrap();
        assert_eq!(second, b"{\"id\":1}");
        let rest = &rest[used2..];
        let (comment, used3) = next_event(rest, 0).unwrap();
        assert_eq!(comment, b"");
        assert!(next_event(&rest[used3..], 0).is_none());
        let (crlf, _) = next_event(b"data: {}\r\n\r\n", 0).unwrap();
        assert_eq!(crlf, b"{}");
        // An end that straddles what was searched before is still found.
        let (split, _) = next_event(b"data: {}\r\n\r\n", 10).unwrap();
        assert_eq!(split, b"{}");
        assert_eq!(crlf, b"{}");
    }
}
