//! `ask_human` through a relay, for a phone that can't reach this computer:
//! tabdeputy connects out to the relay (relay/ in this repository) as a
//! room's host, the user's phone opens the page, which joins the same room,
//! and the relay passes their messages between them.
//!
//! The relay must never see what a hand-off carries: pictures of signed-in
//! pages, and what the user types, passwords included. So every message is
//! sealed with AES-256-GCM under a key that only the link holds, in its
//! `#fragment`, which browsers don't send to servers. The room's name and the
//! direction are bound into each message, so the relay can't move one to
//! another room or send it back the way it came.
//!
//! The relay can still hold, drop or repeat messages. The page starts a
//! session with a random ID each time it connects and numbers its requests;
//! tabdeputy answers a session's requests only in increasing order, and once
//! a newer session starts, never an older one's. So a tap the relay repeats
//! is not tapped again. Replies carry the request's session and number, and
//! the page takes each one once.
//!
//! Each request is one the page would make over HTTP (`super::route`), so
//! the hand-off behaves the same whichever way it comes.

use std::{collections::HashSet, sync::Arc, time::Duration};

use anyhow::{Context, Result, bail};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::{SinkExt, StreamExt};
use http::{Method, Uri};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
    sync::mpsc,
    time::Instant,
};
use tokio_rustls::TlsConnector;
use tokio_tungstenite::tungstenite::{
    Message, client::IntoClientRequest, protocol::WebSocketConfig,
};

use super::{Shared, Status, route};
use crate::tls;

/// The relay used unless `TABDEPUTY_HANDOFF_RELAY` names another. None is
/// published yet.
const PUBLISHED: Option<(&str, &str)> = None;

/// Bound into every message, with the room and the direction.
const PROTOCOL: &str = "tabdeputy-handoff/1";

/// The largest message tabdeputy takes from the phone: a request carries at
/// most a line of text to type.
const MAX_INCOMING: usize = 64 * 1024;

/// Which way a message goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    /// From the phone's page to tabdeputy.
    ToHost,
    /// From tabdeputy to the phone's page.
    ToPhone,
}

impl Direction {
    fn word(self) -> &'static str {
        match self {
            Self::ToHost => "to-host",
            Self::ToPhone => "to-phone",
        }
    }
}

/// A relay and the page that speaks to it.
#[derive(Debug, Clone)]
pub struct Relay {
    /// The relay's address, `wss://` (or `ws://` on this computer, for
    /// development).
    pub socket: String,
    /// The page's address, which the link adds the room and key to.
    pub page: String,
}

impl Relay {
    /// The relay to use: `TABDEPUTY_HANDOFF_RELAY` and
    /// `TABDEPUTY_HANDOFF_PAGE` when both are set, else the published one,
    /// if any. A relay that isn't `wss://` is refused unless it's on this
    /// computer.
    pub fn configured() -> Option<Self> {
        let relay = if let (Ok(socket), Ok(page)) = (
            std::env::var("TABDEPUTY_HANDOFF_RELAY"),
            std::env::var("TABDEPUTY_HANDOFF_PAGE"),
        ) {
            Self { socket, page }
        } else {
            let (socket, page) = PUBLISHED?;
            Self {
                socket: socket.to_owned(),
                page: page.to_owned(),
            }
        };
        match relay.check() {
            Ok(()) => Some(relay),
            Err(e) => {
                tracing::warn!("not using the hand-off relay {}: {e:#}", relay.socket);
                None
            }
        }
    }

    fn check(&self) -> Result<()> {
        let uri: Uri = self.socket.parse().context("not an address")?;
        let host = uri.host().context("no host")?;
        match uri.scheme_str() {
            Some("wss") => Ok(()),
            Some("ws") if loopback(host) => Ok(()),
            _ => bail!("the relay must be wss:// (or ws:// on this computer)"),
        }
    }
}

fn loopback(host: &str) -> bool {
    host == "localhost"
        || host
            .trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// A hand-off's room and key, chosen at random for it.
pub struct Keys {
    /// The room's name: 128 bits in base64url, what the relay knows.
    pub room: String,
    key: [u8; 32],
}

impl Keys {
    pub fn generate() -> Result<Self> {
        let mut room = [0u8; 16];
        let mut key = [0u8; 32];
        getrandom::fill(&mut room).map_err(|e| anyhow::anyhow!("no random numbers: {e}"))?;
        getrandom::fill(&mut key).map_err(|e| anyhow::anyhow!("no random numbers: {e}"))?;
        Ok(Self {
            room: URL_SAFE_NO_PAD.encode(room),
            key,
        })
    }

    /// The link for the user: the page, with the room and key after `#`.
    pub fn link(&self, relay: &Relay) -> String {
        format!(
            "{}#{}.{}",
            relay.page,
            self.room,
            URL_SAFE_NO_PAD.encode(self.key)
        )
    }

    fn aad(&self, direction: Direction) -> Vec<u8> {
        format!("{PROTOCOL} {} {}", self.room, direction.word()).into_bytes()
    }

    fn cipher(&self) -> LessSafeKey {
        LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &self.key).expect("a 256-bit key"))
    }

    /// `plain`, encrypted and authenticated for `direction`: base64url of a
    /// random 96-bit nonce followed by the ciphertext and its tag.
    pub fn seal(&self, direction: Direction, plain: &[u8]) -> Result<String> {
        let mut nonce = [0u8; NONCE_LEN];
        getrandom::fill(&mut nonce).map_err(|e| anyhow::anyhow!("no random numbers: {e}"))?;
        self.seal_with(direction, nonce, plain)
    }

    fn seal_with(
        &self,
        direction: Direction,
        nonce: [u8; NONCE_LEN],
        plain: &[u8],
    ) -> Result<String> {
        let mut data = plain.to_vec();
        self.cipher()
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(self.aad(direction)),
                &mut data,
            )
            .map_err(|_| anyhow::anyhow!("could not encrypt"))?;
        let mut sealed = nonce.to_vec();
        sealed.extend_from_slice(&data);
        Ok(URL_SAFE_NO_PAD.encode(sealed))
    }

    /// The plaintext of a message sealed for `direction` with this key, or
    /// `None` if it wasn't.
    pub fn open(&self, direction: Direction, message: &str) -> Option<Vec<u8>> {
        let sealed = URL_SAFE_NO_PAD.decode(message).ok()?;
        if sealed.len() < NONCE_LEN {
            return None;
        }
        let (nonce, data) = sealed.split_at(NONCE_LEN);
        let nonce = Nonce::try_assume_unique_for_key(nonce).ok()?;
        let mut data = data.to_vec();
        let plain = self
            .cipher()
            .open_in_place(nonce, Aad::from(self.aad(direction)), &mut data)
            .ok()?;
        Some(plain.to_vec())
    }
}

/// One of the page's requests, as sealed in a message.
#[derive(Debug, Deserialize)]
struct Request {
    /// The page's session: random, new each time it connects.
    s: String,
    /// The request's number in the session, from 1 up.
    n: u64,
    /// "GET" or "POST".
    m: String,
    /// The path after the code, as over HTTP: `frame?scale=0.5`.
    p: String,
    /// What a POST sends.
    #[serde(default)]
    b: Option<Value>,
}

/// The answer to a request, as sealed in a message.
#[derive(Debug, Serialize)]
struct Reply<'a> {
    s: &'a str,
    n: u64,
    st: u16,
    ct: &'a str,
    b: &'a str,
}

/// Which requests may be answered: in increasing order within a session,
/// and none from a session a newer one replaced.
#[derive(Debug, Default)]
pub struct Sessions {
    current: Option<(String, u64)>,
    retired: HashSet<String>,
}

impl Sessions {
    /// Whether request `n` of session `s` is new, noting it if so.
    pub fn accept(&mut self, s: &str, n: u64) -> bool {
        match &mut self.current {
            Some((current, last)) if current == s => {
                if n <= *last {
                    return false;
                }
                *last = n;
                true
            }
            _ if self.retired.contains(s) => false,
            _ => {
                if let Some((old, _)) = self.current.take() {
                    self.retired.insert(old);
                }
                self.current = Some((s.to_owned(), n));
                true
            }
        }
    }
}

/// Keeps the hand-off's room open at the relay until the hand-off ends or
/// `deadline` passes, connecting again after a dropped connection.
pub(super) async fn serve(shared: Arc<Shared>, relay: Relay, keys: Keys, deadline: Instant) {
    let keys = Arc::new(keys);
    let mut sessions = Sessions::default();
    let mut ended = shared.status.subscribe();
    let mut backoff = Duration::from_secs(1);
    loop {
        let over = *ended.borrow() != Status::Waiting;
        if over || Instant::now() >= deadline {
            return;
        }
        match connect(&relay, &keys.room).await {
            Ok(ws) => {
                backoff = Duration::from_secs(1);
                if run(ws, &shared, &keys, &mut sessions, deadline).await {
                    return;
                }
            }
            Err(e) => tracing::info!("hand-off relay {}: {e:#}", relay.socket),
        }
        tokio::select! {
            () = tokio::time::sleep(backoff) => {}
            () = tokio::time::sleep_until(deadline) => return,
            // Drops the watch's guard before awaiting again.
            () = async { let _ = ended.wait_for(|s| *s != Status::Waiting).await; } => return,
        }
        backoff = (backoff * 2).min(Duration::from_secs(30));
    }
}

trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}

type Socket = tokio_tungstenite::WebSocketStream<Box<dyn Io>>;

async fn connect(relay: &Relay, room: &str) -> Result<Socket> {
    let address = format!("{}/v1/room/{room}/host", relay.socket.trim_end_matches('/'));
    let request = address.as_str().into_client_request()?;
    let uri = request.uri().clone();
    let host = uri
        .host()
        .context("no host")?
        .trim_matches(['[', ']'])
        .to_owned();
    let tls = uri.scheme_str() == Some("wss");
    let port = uri.port_u16().unwrap_or(if tls { 443 } else { 80 });
    let tcp = tokio::time::timeout(
        Duration::from_secs(10),
        TcpStream::connect((host.as_str(), port)),
    )
    .await
    .context("timed out")??;
    let stream: Box<dyn Io> = if tls {
        let name = rustls::pki_types::ServerName::try_from(host)?;
        let connector = TlsConnector::from(Arc::new(tls::public_client_config()));
        Box::new(connector.connect(name, tcp).await?)
    } else {
        Box::new(tcp)
    };
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_INCOMING))
        .max_frame_size(Some(MAX_INCOMING));
    let (ws, _) =
        tokio_tungstenite::client_async_with_config(request, stream, Some(config)).await?;
    Ok(ws)
}

/// Answers the page's requests on one connection. True once the hand-off is
/// over; false when the connection dropped and is worth opening again.
async fn run(
    ws: Socket,
    shared: &Arc<Shared>,
    keys: &Arc<Keys>,
    sessions: &mut Sessions,
    deadline: Instant,
) -> bool {
    let (mut sink, mut stream) = ws.split();
    let (replies, mut outgoing) = mpsc::channel::<String>(16);
    let mut ended = shared.status.subscribe();
    let mut ping = tokio::time::interval(Duration::from_secs(30));
    // Once the hand-off ends, the room stays open a moment longer, so the
    // page's next requests hear how it ended.
    let mut closing: Option<Instant> = None;
    loop {
        tokio::select! {
            () = tokio::time::sleep_until(closing.unwrap_or(deadline)) => {
                let _ = sink.close().await;
                return true;
            }
            () = async { let _ = ended.wait_for(|s| *s != Status::Waiting).await; }, if closing.is_none() => {
                closing = Some(Instant::now() + Duration::from_secs(3));
            }
            _ = ping.tick() => {
                if sink.send(Message::Ping(Vec::new().into())).await.is_err() {
                    return false;
                }
            }
            Some(reply) = outgoing.recv() => {
                if sink.send(Message::text(reply)).await.is_err() {
                    return false;
                }
            }
            message = stream.next() => match message {
                Some(Ok(Message::Text(text))) => {
                    if let Some(request) = accept(keys, sessions, text.as_str()) {
                        let (shared, keys, replies) =
                            (Arc::clone(shared), Arc::clone(keys), replies.clone());
                        tokio::spawn(async move {
                            if let Some(sealed) = answer(&shared, &keys, request).await {
                                let _ = replies.send(sealed).await;
                            }
                        });
                    }
                }
                Some(Ok(Message::Close(_)) | Err(_)) | None => return false,
                Some(Ok(_)) => {}
            },
        }
    }
}

/// The request in a message, if it was sealed with this hand-off's key and
/// is new.
fn accept(keys: &Keys, sessions: &mut Sessions, message: &str) -> Option<Request> {
    let plain = keys.open(Direction::ToHost, message)?;
    let request: Request = serde_json::from_slice(&plain).ok()?;
    sessions.accept(&request.s, request.n).then_some(request)
}

async fn answer(shared: &Shared, keys: &Keys, request: Request) -> Option<String> {
    let method = match request.m.as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        _ => return None,
    };
    let (rest, query) = request
        .p
        .split_once('?')
        .map_or((request.p.as_str(), None), |(p, q)| (p, Some(q)));
    let answer = route(shared, &method, rest, query, request.b).await;
    let reply = serde_json::to_vec(&Reply {
        s: &request.s,
        n: request.n,
        st: answer.status.as_u16(),
        ct: answer.content_type,
        b: &answer.body,
    })
    .ok()?;
    keys.seal(Direction::ToPhone, &reply).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys() -> Keys {
        Keys {
            room: "AAAAAAAAAAAAAAAAAAAAAA".to_owned(),
            key: [7; 32],
        }
    }

    #[test]
    fn a_message_opens_only_with_its_key_room_and_direction() {
        let keys = keys();
        let sealed = keys.seal(Direction::ToHost, b"hello").unwrap();
        assert_eq!(keys.open(Direction::ToHost, &sealed).unwrap(), b"hello");
        // Sent back the way it came.
        assert!(keys.open(Direction::ToPhone, &sealed).is_none());
        // Moved to another room.
        let other_room = Keys {
            room: "BBBBBBBBBBBBBBBBBBBBBB".to_owned(),
            key: [7; 32],
        };
        assert!(other_room.open(Direction::ToHost, &sealed).is_none());
        // Another key.
        let other_key = Keys {
            room: keys.room.clone(),
            key: [8; 32],
        };
        assert!(other_key.open(Direction::ToHost, &sealed).is_none());
        // Changed in transit.
        let mut bytes = URL_SAFE_NO_PAD.decode(&sealed).unwrap();
        *bytes.last_mut().unwrap() ^= 1;
        assert!(
            keys.open(Direction::ToHost, &URL_SAFE_NO_PAD.encode(bytes))
                .is_none()
        );
        assert!(keys.open(Direction::ToHost, "").is_none());
        assert!(keys.open(Direction::ToHost, "not base64!").is_none());
    }

    #[test]
    fn each_seal_uses_a_new_nonce() {
        let keys = keys();
        let a = keys.seal(Direction::ToHost, b"same").unwrap();
        let b = keys.seal(Direction::ToHost, b"same").unwrap();
        assert_ne!(a, b);
    }

    /// The same vector is in relay/tests/page.test.mts, so the page's
    /// `WebCrypto` and tabdeputy's ring are checked to agree.
    #[test]
    fn opens_what_the_page_sealed() {
        let keys = keys();
        let sealed = "AAECAwQFBgcICQoLbOCZdLLXqBf6MoXyHq-mOS9nHw";
        assert_eq!(keys.open(Direction::ToHost, sealed).unwrap(), b"tap");
    }

    /// And this one too, for the other way.
    #[test]
    fn seals_what_the_page_opens() {
        let nonce = std::array::from_fn(|i| u8::try_from(i).unwrap());
        assert_eq!(
            keys()
                .seal_with(Direction::ToPhone, nonce, br#"{"ok":true}"#)
                .unwrap(),
            "AAECAwQFBgcICQoLY6OGGz8zrTsC15gXeRRurT4Hc0Kk2jUKYxgO"
        );
    }

    #[test]
    fn requests_are_answered_once_in_order_and_old_sessions_never() {
        let mut sessions = Sessions::default();
        assert!(sessions.accept("a", 1));
        assert!(sessions.accept("a", 2));
        // Repeated, or out of order.
        assert!(!sessions.accept("a", 2));
        assert!(!sessions.accept("a", 1));
        // The page connected again.
        assert!(sessions.accept("b", 1));
        assert!(!sessions.accept("a", 3));
        assert!(sessions.accept("b", 2));
        assert!(sessions.accept("c", 1));
        assert!(!sessions.accept("b", 3));
    }

    #[test]
    fn a_link_carries_the_room_and_key_after_the_hash() {
        let relay = Relay {
            socket: "wss://relay.example".to_owned(),
            page: "https://page.example/handoff/".to_owned(),
        };
        let link = keys().link(&relay);
        let (page, fragment) = link.split_once('#').unwrap();
        assert_eq!(page, "https://page.example/handoff/");
        let (room, key) = fragment.split_once('.').unwrap();
        assert_eq!(room, "AAAAAAAAAAAAAAAAAAAAAA");
        assert_eq!(URL_SAFE_NO_PAD.decode(key).unwrap(), [7; 32]);
    }

    #[test]
    fn only_a_secure_relay_is_used_off_this_computer() {
        let relay = |socket: &str| Relay {
            socket: socket.to_owned(),
            page: "https://page.example/".to_owned(),
        };
        assert!(relay("wss://relay.example").check().is_ok());
        assert!(relay("ws://127.0.0.1:8787").check().is_ok());
        assert!(relay("ws://localhost:8787").check().is_ok());
        assert!(relay("ws://[::1]:8787").check().is_ok());
        assert!(relay("ws://relay.example").check().is_err());
        assert!(relay("https://relay.example").check().is_err());
    }
}
