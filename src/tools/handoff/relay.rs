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
//! is not tapped again. Each request also says when the page made it, so one
//! held back arrives too late to be done. Replies carry the request's session
//! and number, and the page takes each one once.
//!
//! The link is all it takes to act in the tab, so the first device to use it
//! keeps it: the page names its device with a random ID kept for the tab's
//! life, and tabdeputy refuses any other. And only tabdeputy may be the
//! room's host: it opens the room with a token of its own, which the link
//! doesn't carry, so someone with the link can't take its place when its
//! connection drops.
//!
//! Each request is one the page would make over HTTP (`super::route`), so
//! the hand-off behaves the same whichever way it comes.

use std::{collections::HashSet, sync::Arc, time::Duration};

use anyhow::{Context, Result, bail};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::{SinkExt, StreamExt};
use http::{Method, StatusCode, Uri};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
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

use super::{Answer, Shared, Status, route};
use crate::tls;

/// The relay used unless `TABDEPUTY_HANDOFF_RELAY` names another. None is
/// published yet.
const PUBLISHED: Option<(&str, &str)> = None;

/// Bound into every message, with the room and the direction.
const PROTOCOL: &str = "tabdeputy-handoff/1";

/// The largest message tabdeputy takes from the phone: a request carries at
/// most a line of text to type.
const MAX_INCOMING: usize = 64 * 1024;

/// The largest message the relay passes from tabdeputy (relay/src/limits.ts),
/// with room to spare.
const MAX_OUTGOING: usize = 1000 * 1000;

/// How much later than its session's others a request may arrive and still
/// be done. A tap the relay held back for longer is refused.
const MAX_DELAY: Duration = Duration::from_secs(10);

/// How long a connection may go without a word from the relay, which answers
/// tabdeputy's ping every 30 seconds.
const SILENCE: Duration = Duration::from_secs(75);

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

    /// The relay and the page must be reached securely, except on this
    /// computer: the page gets the key, so whoever serves it could read
    /// everything.
    fn check(&self) -> Result<()> {
        let uri: Uri = self.socket.parse().context("not an address")?;
        let host = uri.host().context("no host")?;
        match uri.scheme_str() {
            Some("wss") => {}
            Some("ws") if loopback(host) => {}
            _ => bail!("the relay must be wss:// (or ws:// on this computer)"),
        }
        if self.page.contains('#') {
            bail!("the page's address can't have a #");
        }
        let page: Uri = self.page.parse().context("the page: not an address")?;
        let page_host = page.host().context("the page: no host")?;
        match page.scheme_str() {
            Some("https") => {}
            Some("http") if loopback(page_host) => {}
            _ => bail!("the page must be https:// (or http:// on this computer)"),
        }
        if let Some((_, published)) = PUBLISHED
            && published != self.page
        {
            tracing::warn!("the hand-off page is {}, not the published one", self.page);
        }
        Ok(())
    }
}

fn loopback(host: &str) -> bool {
    host == "localhost"
        || host
            .trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// A hand-off's room and keys, chosen at random for it.
pub struct Keys {
    /// The room's name: 128 bits in base64url, what the relay knows.
    pub room: String,
    key: [u8; 32],
    /// What makes this tabdeputy the room's host at the relay: 128 bits in
    /// base64url, never in the link.
    host: String,
}

impl Keys {
    pub fn generate() -> Result<Self> {
        let mut room = [0u8; 16];
        let mut key = [0u8; 32];
        let mut host = [0u8; 16];
        for bytes in [&mut room[..], &mut key[..], &mut host[..]] {
            getrandom::fill(bytes).map_err(|e| anyhow::anyhow!("no random numbers: {e}"))?;
        }
        Ok(Self {
            room: URL_SAFE_NO_PAD.encode(room),
            key,
            host: URL_SAFE_NO_PAD.encode(host),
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
    /// The page's device: random, the same for the tab's life.
    d: String,
    /// When the page made the request: milliseconds since the session began.
    t: u64,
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

/// Which requests may be answered: from the first device only, in
/// increasing order within a session, none from a session a newer one
/// replaced, and none held back.
#[derive(Debug, Default)]
pub struct Sessions {
    device: Option<String>,
    current: Option<Session>,
    retired: HashSet<String>,
}

#[derive(Debug)]
struct Session {
    id: String,
    last: u64,
    /// When the session began, as near as its requests tell: each one's
    /// arrival less its age, the earliest so far. The quickest to arrive
    /// gives the best estimate; a held one gives a later start.
    start: Instant,
}

/// Why a request isn't done.
#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// Seen already, or older than one that was: dropped without a word.
    Repeat,
    /// From a device other than the first to use the link.
    OtherDevice,
    /// Held back on its way.
    Late,
}

impl Sessions {
    /// Whether request `n` of session `s` from device `d`, made `t` into the
    /// session and arriving `now`, may be done, noting it if it is new.
    pub fn accept(
        &mut self,
        s: &str,
        n: u64,
        d: &str,
        t: Duration,
        now: Instant,
    ) -> Result<(), Refusal> {
        if self.device.as_deref().is_some_and(|first| first != d) {
            return Err(Refusal::OtherDevice);
        }
        let start = now.checked_sub(t).unwrap_or(now);
        match &mut self.current {
            Some(current) if current.id == s => {
                if n <= current.last {
                    return Err(Refusal::Repeat);
                }
                current.last = n;
                current.start = current.start.min(start);
                if start.duration_since(current.start) > MAX_DELAY {
                    return Err(Refusal::Late);
                }
            }
            _ if self.retired.contains(s) => return Err(Refusal::Repeat),
            _ => {
                if let Some(old) = self.current.take() {
                    self.retired.insert(old.id);
                }
                self.current = Some(Session {
                    id: s.to_owned(),
                    last: n,
                    start,
                });
            }
        }
        self.device.get_or_insert_with(|| d.to_owned());
        Ok(())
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
        // However the relay or the network stalls, connecting gives up in
        // time, and at once when the hand-off is over.
        let connected = tokio::select! {
            connected = tokio::time::timeout(Duration::from_secs(20), connect(&relay, &keys)) => {
                connected.unwrap_or_else(|_| Err(anyhow::anyhow!("timed out")))
            }
            () = tokio::time::sleep_until(deadline) => return,
            () = async { let _ = ended.wait_for(|s| *s != Status::Waiting).await; } => return,
        };
        match connected {
            Ok(ws) => {
                let since = Instant::now();
                if run(ws, &shared, &keys, &mut sessions, deadline).await {
                    return;
                }
                // Only a connection that lasted starts the waits afresh: one
                // the relay keeps closing at once is tried less and less.
                if since.elapsed() > Duration::from_secs(10) {
                    backoff = Duration::from_secs(1);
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

async fn connect(relay: &Relay, keys: &Keys) -> Result<Socket> {
    let address = format!(
        "{}/v1/room/{}/host",
        relay.socket.trim_end_matches('/'),
        keys.room
    );
    let mut request = address.as_str().into_client_request()?;
    request.headers_mut().insert(
        http::header::AUTHORIZATION,
        format!("Bearer {}", keys.host).parse()?,
    );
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
    // The relay answers "ping" with "pong" itself; a connection that hears
    // nothing at all for a while is dead, however it looks.
    let mut ping = tokio::time::interval(Duration::from_secs(30));
    let mut heard = Instant::now();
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
                if heard.elapsed() > SILENCE || sink.send(Message::text("ping")).await.is_err() {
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
                    heard = Instant::now();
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
                Some(Ok(_)) => heard = Instant::now(),
            },
        }
    }
}

/// A request to answer: to do, or to refuse with a word to the page.
struct Accepted {
    request: Request,
    refused: Option<Refusal>,
}

/// The request in a message, if it was sealed with this hand-off's key and
/// is new.
fn accept(keys: &Keys, sessions: &mut Sessions, message: &str) -> Option<Accepted> {
    let plain = keys.open(Direction::ToHost, message)?;
    let request: Request = serde_json::from_slice(&plain).ok()?;
    let verdict = sessions.accept(
        &request.s,
        request.n,
        &request.d,
        Duration::from_millis(request.t),
        Instant::now(),
    );
    match verdict {
        Ok(()) => Some(Accepted {
            request,
            refused: None,
        }),
        Err(Refusal::Repeat) => None,
        Err(refusal) => Some(Accepted {
            request,
            refused: Some(refusal),
        }),
    }
}

async fn answer(shared: &Shared, keys: &Keys, accepted: Accepted) -> Option<String> {
    let Accepted { request, refused } = accepted;
    let answer = match refused {
        Some(Refusal::OtherDevice) => Answer::new(
            StatusCode::CONFLICT,
            "text/plain",
            "This link is open on another device. Ask for a new one.",
        ),
        Some(Refusal::Late) => Answer::new(
            StatusCode::REQUEST_TIMEOUT,
            "text/plain",
            "That took too long to arrive, so it wasn't done. Try again.",
        ),
        Some(Refusal::Repeat) | None => {
            let method = match request.m.as_str() {
                "GET" => Method::GET,
                "POST" => Method::POST,
                _ => return None,
            };
            let (rest, query) = request
                .p
                .split_once('?')
                .map_or((request.p.as_str(), None), |(p, q)| (p, Some(q)));
            route(shared, &method, rest, query, request.b.clone()).await
        }
    };
    let sealed = seal_reply(keys, &request, &answer)?;
    if sealed.len() <= MAX_OUTGOING {
        return Some(sealed);
    }
    // The relay would close the connection over it, and again over the next
    // frame: say so instead, as the page shows a frame's error.
    let too_big = Answer::json(&json!({
        "error": "The picture is too big to send through the relay."
    }));
    seal_reply(keys, &request, &too_big)
}

fn seal_reply(keys: &Keys, request: &Request, answer: &Answer) -> Option<String> {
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
            host: "BBBBBBBBBBBBBBBBBBBBBB".to_owned(),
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
            ..super::tests::keys()
        };
        assert!(other_room.open(Direction::ToHost, &sealed).is_none());
        // Another key.
        let other_key = Keys {
            key: [8; 32],
            ..super::tests::keys()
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

    /// Request `n` of session `s`, from device "phone", made `t` ms into
    /// the session and arriving `at` ms after the hand-off began.
    fn accept(sessions: &mut Sessions, s: &str, n: u64, t: u64, at: u64) -> Result<(), Refusal> {
        let began = Instant::now();
        sessions.accept(
            s,
            n,
            "phone",
            Duration::from_millis(t),
            began + Duration::from_millis(at),
        )
    }

    #[test]
    fn requests_are_answered_once_in_order_and_old_sessions_never() {
        let mut sessions = Sessions::default();
        assert_eq!(accept(&mut sessions, "a", 1, 0, 0), Ok(()));
        assert_eq!(accept(&mut sessions, "a", 2, 0, 0), Ok(()));
        // Repeated, or out of order.
        assert_eq!(accept(&mut sessions, "a", 2, 0, 0), Err(Refusal::Repeat));
        assert_eq!(accept(&mut sessions, "a", 1, 0, 0), Err(Refusal::Repeat));
        // The page connected again.
        assert_eq!(accept(&mut sessions, "b", 1, 0, 0), Ok(()));
        assert_eq!(accept(&mut sessions, "a", 3, 0, 0), Err(Refusal::Repeat));
        assert_eq!(accept(&mut sessions, "b", 2, 0, 0), Ok(()));
        assert_eq!(accept(&mut sessions, "c", 1, 0, 0), Ok(()));
        assert_eq!(accept(&mut sessions, "b", 3, 0, 0), Err(Refusal::Repeat));
    }

    #[test]
    fn the_first_device_keeps_the_link() {
        let mut sessions = Sessions::default();
        let now = Instant::now();
        assert_eq!(
            sessions.accept("a", 1, "first", Duration::ZERO, now),
            Ok(())
        );
        assert_eq!(
            sessions.accept("b", 1, "second", Duration::ZERO, now),
            Err(Refusal::OtherDevice)
        );
        // A reload on the first device is a new session from it.
        assert_eq!(
            sessions.accept("c", 1, "first", Duration::ZERO, now),
            Ok(())
        );
    }

    #[test]
    fn a_request_held_back_is_refused() {
        let mut sessions = Sessions::default();
        // Made at 0, 1 and 2 seconds; the first two arrive at once.
        assert_eq!(accept(&mut sessions, "a", 1, 0, 100), Ok(()));
        assert_eq!(accept(&mut sessions, "a", 2, 1000, 1100), Ok(()));
        // Slow, but not held.
        assert_eq!(accept(&mut sessions, "a", 3, 2000, 9000), Ok(()));
        // Held for a minute.
        assert_eq!(
            accept(&mut sessions, "a", 4, 3000, 63_000),
            Err(Refusal::Late)
        );
        // And not done later either.
        assert_eq!(
            accept(&mut sessions, "a", 4, 3000, 3100),
            Err(Refusal::Repeat)
        );
        assert_eq!(accept(&mut sessions, "a", 5, 4000, 4100), Ok(()));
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
    fn only_a_secure_page_is_used_off_this_computer() {
        let relay = |page: &str| Relay {
            socket: "wss://relay.example".to_owned(),
            page: page.to_owned(),
        };
        assert!(relay("https://page.example/").check().is_ok());
        assert!(relay("http://localhost:8080/").check().is_ok());
        assert!(relay("http://page.example/").check().is_err());
        assert!(relay("https://page.example/#x").check().is_err());
        assert!(relay("file:///page.html").check().is_err());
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
