//! `tabdeputy serve --mcp`: MCP over HTTP (Streamable HTTP), so an agent on
//! another machine can use the browser this `tabdeputy serve` hosts without an
//! SSH server on the device. It serves the same tools as the stdio server,
//! through the same bridge, so the browser sees it as one more MCP server.
//!
//! The endpoint is reachable from other machines, so every request must carry
//! the token this prints, as `Authorization: Bearer <token>`. Connections are
//! encrypted with TLS, under a certificate the agent's `tabdeputy remote` knows
//! by its fingerprint (src/tls.rs), so they are safe on any network.
//! Unencrypted HTTP, which shows the token to anyone on the network, is
//! served on loopback, and elsewhere only if asked: on a VPN (Tailscale,
//! WireGuard, OpenVPN and the like), whose traffic is encrypted, or with
//! `--any-network` on any network. Requests from web pages (any with an
//! `Origin` header) are refused before the token is checked.

use std::{
    convert::Infallible,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result};
use bytes::Bytes;
use http::{HeaderValue, Request, Response, StatusCode, header};
use http_body_util::{BodyExt, Full, combinators::BoxBody};
use hyper::{body::Incoming, server::conn::http1, service::service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use rmcp::transport::streamable_http_server::{
    StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::oneshot,
};
use tokio_rustls::TlsAcceptor;
use tower_service::Service as _;

use crate::{
    bridge::ServerIdentity,
    mcp::TabdeputyServer,
    paths,
    serve::{self, WaitingRoom},
    tls,
};

/// The path the MCP endpoint is served at.
const PATH: &str = "/mcp";
/// The port `tabdeputy serve --mcp` and `tabdeputy remote` use unless told
/// otherwise.
pub const DEFAULT_PORT: u16 = 47_391;
/// How long a new connection has to start its TLS handshake or request, and
/// to finish the handshake.
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
/// The first byte of a TLS connection: a handshake record. No HTTP request
/// starts with it.
const TLS_HANDSHAKE: u8 = 0x16;
/// How long a request's headers may take to arrive.
const HEADER_TIMEOUT: Duration = Duration::from_secs(30);
/// How many connections may be open without having sent the token yet.
const MAX_UNPROVEN: usize = 64;

type Reply = Response<BoxBody<Bytes, Infallible>>;
type Mcp = StreamableHttpService<TabdeputyServer, LocalSessionManager>;

/// How `tabdeputy serve` offers MCP over HTTP.
#[derive(Debug, Clone, Copy)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "each is a switch of `tabdeputy serve`"
)]
pub struct Options {
    /// The port to listen on, on every address.
    pub port: u16,
    /// Also serve unencrypted HTTP beyond loopback: on a VPN, or with
    /// `any_network`, anywhere.
    pub plain_http: bool,
    /// With `plain_http`, serve unencrypted HTTP on any network.
    pub any_network: bool,
    /// Make a new token; the old one stops working.
    pub new_token: bool,
    /// Make a new certificate; agents need its new fingerprint.
    pub new_certificate: bool,
}

/// Which unencrypted connections are served.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Plain {
    /// Only over loopback.
    Loopback,
    /// Over loopback and a VPN.
    Vpn,
    /// Over any network.
    Anywhere,
}

impl Plain {
    fn from(options: Options) -> Self {
        match (options.plain_http, options.any_network) {
            (false, _) => Self::Loopback,
            (true, false) => Self::Vpn,
            (true, true) => Self::Anywhere,
        }
    }

    /// Whether an unencrypted connection that arrived on `local` is served.
    /// `vpn` lists this device's VPN addresses, and is called only if needed.
    fn allows(self, local: IpAddr, vpn: impl FnOnce() -> Vec<IpAddr>) -> bool {
        match self {
            _ if local.is_loopback() => true,
            Self::Loopback => false,
            Self::Vpn => private_route(local, &vpn()),
            Self::Anywhere => true,
        }
    }
}

/// MCP over HTTP, listening and ready to run.
pub struct Bound {
    listener: TcpListener,
    listener6: Option<TcpListener>,
    token: String,
    fingerprint: String,
    tls: TlsAcceptor,
    plain: Plain,
}

/// Reads or makes the token and certificate, and takes the port.
///
/// # Errors
///
/// When the token or certificate cannot be read or saved, or the port is
/// taken.
pub async fn bind(options: Options) -> Result<Bound> {
    let token = serve::saved_code("mcp-token", options.new_token)?;
    let (config, fingerprint) = tls::server_config(&paths::data_dir()?, options.new_certificate)?;
    let port = options.port;
    let listener = TcpListener::bind(("0.0.0.0", port))
        .await
        .with_context(|| format!("listening on port {port}"))?;
    // Loopback over IPv6 too, as `localhost` may resolve to ::1 first. A
    // device without IPv6 does without.
    let listener6 = TcpListener::bind((Ipv6Addr::LOCALHOST, port)).await.ok();
    Ok(Bound {
        listener,
        listener6,
        token,
        fingerprint,
        tls: TlsAcceptor::from(config),
        plain: Plain::from(options),
    })
}

impl Bound {
    /// Prints the address, token and fingerprint, for the user to copy.
    pub fn print(&self) {
        let port = self.listener.local_addr().map_or(0, |a| a.port());
        let (token, fingerprint) = (&self.token, &self.fingerprint);
        let list = |any| {
            agent_addresses(any)
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
        };
        let all = list(true);
        let address = all.first().map_or("<address>", String::as_str);
        println!(
            "MCP over HTTPS on port {port}, at any address of this device ({}).",
            if all.is_empty() {
                "none found".to_owned()
            } else {
                all.join(", ")
            }
        );
        println!("MCP token: {token}");
        println!("Certificate fingerprint: {fingerprint}");
        println!(
            "On the agent's computer, with tabdeputy installed: claude mcp add tabdeputy-phone \
             -e TABDEPUTY_TOKEN={token} -- tabdeputy remote {address}:{port} --fingerprint {fingerprint}"
        );
        let reach = match self.plain {
            Plain::Loopback => return,
            Plain::Anywhere => "any address of this device".to_owned(),
            Plain::Vpn => match list(false) {
                vpn if vpn.is_empty() => {
                    "this device's address on a VPN (none found: start one)".to_owned()
                }
                vpn => format!("this device's address on a VPN ({})", vpn.join(", ")),
            },
        };
        println!(
            "Unencrypted MCP over HTTP too: http://<address>:{port}{PATH}, where <address> is \
             {reach}, with --header \"Authorization: Bearer {token}\"."
        );
    }

    /// Serves until accepting a connection fails.
    ///
    /// # Errors
    ///
    /// When accepting a connection fails.
    pub async fn run(self) -> Result<()> {
        serve_mcp(self).await
    }
}

/// Accepts connections for good.
async fn serve_mcp(bound: Bound) -> Result<()> {
    // The agent is on another computer, so a path it names would be read on
    // this one: it sends files by content instead.
    let server = TabdeputyServer::new(
        ServerIdentity {
            name: Some("MCP over HTTP".to_owned()),
            folder: String::new(),
            client: None,
        },
        false,
    );
    let mcp: Mcp = StreamableHttpService::new(
        move || Ok(server.clone()),
        Arc::new(LocalSessionManager::default()),
        // The token, not the Host header, is what keeps others out; agents
        // reach this by whatever name or address the device has.
        StreamableHttpServerConfig::default().disable_allowed_hosts(),
    );
    let token: Arc<str> = serve::normalize(&bound.token).into();
    let room = Arc::new(WaitingRoom::new(MAX_UNPROVEN));
    loop {
        let accepted = match &bound.listener6 {
            Some(listener6) => tokio::select! {
                accepted = bound.listener.accept() => accepted,
                accepted = listener6.accept() => accepted,
            },
            None => bound.listener.accept().await,
        };
        // Out of files, say: a moment later some will have closed. Giving up
        // would stop the browser's side of `tabdeputy serve` too.
        let (stream, peer) = match accepted {
            Ok(accepted) => accepted,
            Err(e) => {
                tracing::warn!("accepting an MCP connection failed: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let link = Link {
            mcp: mcp.clone(),
            token: Arc::clone(&token),
            room: Arc::clone(&room),
        };
        let (tls, plain) = (bound.tls.clone(), bound.plain);
        tokio::spawn(async move {
            let (id, closed) = link.room.enter(peer.ip().to_canonical());
            let room = Arc::clone(&link.room);
            tokio::select! {
                ended = connection(stream, peer, link, id, tls, plain) => {
                    if let Err(e) = ended {
                        tracing::debug!("MCP connection from {peer} ended: {e:#}");
                    }
                }
                () = close_when_told(closed) => {
                    tracing::debug!("closed MCP connection from {peer} to make room");
                }
            }
            room.leave(id);
        });
    }
}

/// What every connection shares: the MCP service, the token, and the room
/// connections wait in until they send it.
#[derive(Clone)]
struct Link {
    mcp: Mcp,
    token: Arc<str>,
    room: Arc<WaitingRoom>,
}

/// Returns when the waiting room closes this connection; never, once it has
/// left the room (which drops the sender).
async fn close_when_told(closed: oneshot::Receiver<()>) {
    if closed.await.is_err() {
        std::future::pending::<()>().await;
    }
}

/// Serves one connection: TLS if it starts with a handshake, otherwise
/// unencrypted HTTP if `plain` allows it there.
async fn connection(
    stream: TcpStream,
    peer: SocketAddr,
    link: Link,
    id: u64,
    tls: TlsAcceptor,
    plain: Plain,
) -> Result<()> {
    let mut first = [0u8; 1];
    let read = tokio::time::timeout(HELLO_TIMEOUT, stream.peek(&mut first))
        .await
        .context("sent nothing")??;
    if read == 0 {
        return Ok(());
    }
    if first[0] == TLS_HANDSHAKE {
        let stream = tokio::time::timeout(HELLO_TIMEOUT, tls.accept(stream))
            .await
            .context("TLS handshake took too long")?
            .context("TLS handshake")?;
        return serve_http(stream, link, id).await;
    }
    let local = stream.local_addr()?.ip().to_canonical();
    if plain.allows(local, vpn_addresses) {
        return serve_http(stream, link, id).await;
    }
    tracing::info!("refused unencrypted MCP connection from {peer} on {local}");
    refuse_plain(stream).await
}

/// Tells an unencrypted client why it is refused, as an HTTP reply.
async fn refuse_plain(mut stream: TcpStream) -> Result<()> {
    let text = "tabdeputy takes only encrypted connections here. On the agent's computer, \
                connect with `tabdeputy remote` and the fingerprint the tabdeputy app or \
                `tabdeputy serve` shows, or allow unencrypted HTTP there.";
    let reply = format!(
        "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n{text}",
        text.len()
    );
    stream.write_all(reply.as_bytes()).await?;
    stream.shutdown().await?;
    Ok(())
}

/// Serves MCP over HTTP/1.1 on `io` until the client closes it. The first
/// request with the token takes the connection (`id`) out of the waiting
/// room; a refused one closes it.
async fn serve_http<S>(io: S, link: Link, id: u64) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let handler = service_fn(move |request: Request<Incoming>| {
        let mut link = link.clone();
        async move {
            if let Some(reply) = refusal(&request, &link.token) {
                return Ok::<_, Infallible>(reply);
            }
            link.room.leave(id);
            match link.mcp.call(request).await {
                Ok(reply) => Ok(reply),
                Err(never) => match never {},
            }
        }
    });
    http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(HEADER_TIMEOUT)
        .serve_connection(TokioIo::new(io), handler)
        .await?;
    Ok(())
}

/// Whether a connection that arrived on `local` came over loopback or a VPN:
/// one of `vpn`, the addresses of this device's VPN interfaces, or one of
/// Tailscale's, wherever its interface goes by another name.
pub(crate) fn private_route(local: IpAddr, vpn: &[IpAddr]) -> bool {
    local.is_loopback() || tailscale(local) || vpn.contains(&local)
}

/// Whether `ip` is one of Tailscale's: `100.64.0.0/10` or `fd7a:115c:a1e0::/48`.
fn tailscale(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, ..] = ip.octets();
            a == 100 && b & 0xC0 == 64
        }
        IpAddr::V6(ip) => {
            let s = ip.segments();
            s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
        }
    }
}

/// Whether an interface with this name is a VPN's. Unix names: `tun` and
/// `tap` devices (OpenVPN, AnyConnect, and every VPN app on Android, through
/// its `VpnService`), `wg` (WireGuard), `utun` (macOS), `tailscale` and `zt`
/// (ZeroTier). Windows names adapters for what they are ("Tailscale",
/// "WireGuard Tunnel", "OpenVPN Data Channel Offload").
fn vpn_interface(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    ["tun", "tap", "wg", "utun", "tailscale", "zt"]
        .iter()
        .any(|prefix| name.starts_with(prefix))
        || ["vpn", "wireguard", "tailscale", "zerotier"]
            .iter()
            .any(|word| name.contains(word))
}

/// The addresses of this device's VPN interfaces.
pub(crate) fn vpn_addresses() -> Vec<IpAddr> {
    interfaces()
        .into_iter()
        .filter(|(name, _)| vpn_interface(name))
        .map(|(_, ip)| ip)
        .collect()
}

/// This device's interfaces, as (name, address) pairs, without loopback and
/// link-local addresses. Where none can be listed (in Termux, Android keeps
/// apps from listing them), the address the default route leaves from.
fn interfaces() -> Vec<(String, IpAddr)> {
    let listed = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| !i.is_loopback() && !i.is_link_local())
        .map(|i| (i.name, i.addr.ip()))
        .collect();
    or_routed(listed, routed_address)
}

/// `listed`, or if it is empty, the routed address, with no name: so it is
/// never taken for a VPN's.
fn or_routed(
    listed: Vec<(String, IpAddr)>,
    routed: impl FnOnce() -> Option<IpAddr>,
) -> Vec<(String, IpAddr)> {
    if !listed.is_empty() {
        return listed;
    }
    routed().map(|ip| (String::new(), ip)).into_iter().collect()
}

/// The address this device sends from by default. Connecting a UDP socket
/// sends nothing: it only picks the route, here to a documentation address.
fn routed_address() -> Option<IpAddr> {
    let socket = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_unspecified() && !ip.is_loopback()).then_some(ip)
}

/// The IPv4 addresses an agent on another device can use: those on a VPN, or
/// with `any_network`, every one. IPv4 only, as tabdeputy listens on IPv6 only
/// for loopback.
#[must_use]
pub fn agent_addresses(any_network: bool) -> Vec<IpAddr> {
    reachable(&interfaces(), any_network)
}

fn reachable(interfaces: &[(String, IpAddr)], any_network: bool) -> Vec<IpAddr> {
    let mut found: Vec<IpAddr> = interfaces
        .iter()
        .filter(|(name, ip)| ip.is_ipv4() && (any_network || vpn_interface(name) || tailscale(*ip)))
        .map(|(_, ip)| *ip)
        .collect();
    found.dedup();
    found
}

/// Why `request` is refused, as the reply to send, or `None` to serve it.
/// `token` is normalized.
fn refusal<B>(request: &Request<B>, token: &str) -> Option<Reply> {
    if request.headers().contains_key(header::ORIGIN) {
        return Some(reply(
            StatusCode::FORBIDDEN,
            "Web pages may not use tabdeputy.",
        ));
    }
    let given = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    if !given.is_some_and(|given| serve::same_code(given, token)) {
        let mut refused = reply(
            StatusCode::UNAUTHORIZED,
            "Send the token tabdeputy serve printed as Authorization: Bearer <token>.",
        );
        refused
            .headers_mut()
            .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        return Some(refused);
    }
    if request.uri().path() != PATH {
        return Some(reply(StatusCode::NOT_FOUND, "MCP is served at /mcp."));
    }
    None
}

/// A refusal, which also closes the connection: only a client with the token
/// keeps one open.
fn reply(status: StatusCode, text: &'static str) -> Reply {
    let mut reply = Response::new(Full::new(Bytes::from_static(text.as_bytes())).boxed());
    *reply.status_mut() = status;
    reply
        .headers_mut()
        .insert(header::CONNECTION, HeaderValue::from_static("close"));
    reply
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_loopback_tailscale_and_vpn_addresses() {
        let vpn: Vec<IpAddr> = vec!["10.8.0.6".parse().unwrap()];
        for ok in [
            "127.0.0.1",
            "::1",
            "100.84.148.86",
            "100.64.0.1",
            "100.127.255.254",
            "fd7a:115c:a1e0::1",
            "10.8.0.6",
        ] {
            assert!(private_route(ok.parse().unwrap(), &vpn), "{ok}");
        }
        for no in [
            "192.168.1.5",
            "10.0.0.2",
            "100.128.0.1",
            "100.63.255.255",
            "0.0.0.0",
            "fe80::1",
            "fd7a:115c:a1e1::1",
        ] {
            assert!(!private_route(no.parse().unwrap(), &vpn), "{no}");
        }
    }

    #[test]
    fn serves_unencrypted_http_only_where_allowed() {
        let vpn = || vec!["10.8.0.6".parse().unwrap()];
        let at = |plain: Plain, ip: &str| plain.allows(ip.parse().unwrap(), vpn);
        for plain in [Plain::Loopback, Plain::Vpn, Plain::Anywhere] {
            assert!(at(plain, "127.0.0.1"), "{plain:?}");
            assert!(at(plain, "::1"), "{plain:?}");
        }
        assert!(!at(Plain::Loopback, "100.84.148.86"));
        assert!(!at(Plain::Loopback, "10.8.0.6"));
        assert!(!at(Plain::Loopback, "192.168.1.51"));
        assert!(at(Plain::Vpn, "100.84.148.86"));
        assert!(at(Plain::Vpn, "10.8.0.6"));
        assert!(!at(Plain::Vpn, "192.168.1.51"));
        assert!(at(Plain::Anywhere, "192.168.1.51"));
        let options = |plain_http, any_network| Options {
            port: 0,
            plain_http,
            any_network,
            new_token: false,
            new_certificate: false,
        };
        assert_eq!(Plain::from(options(false, true)), Plain::Loopback);
        assert_eq!(Plain::from(options(true, false)), Plain::Vpn);
        assert_eq!(Plain::from(options(true, true)), Plain::Anywhere);
    }

    #[test]
    fn tells_vpn_interfaces_by_name() {
        for vpn in [
            "tun0",
            "tap1",
            "wg0",
            "utun3",
            "tailscale0",
            "ztabcdef12",
            "Tailscale",
            "WireGuard Tunnel",
            "OpenVPN Data Channel Offload",
            "Cisco AnyConnect Secure Mobility Client VPN",
        ] {
            assert!(vpn_interface(vpn), "{vpn}");
        }
        for other in [
            "wlan0",
            "eth0",
            "rmnet_data0",
            "en0",
            "lo",
            "Wi-Fi",
            "Ethernet",
            "ppp0",
        ] {
            assert!(!vpn_interface(other), "{other}");
        }
    }

    #[test]
    fn lists_vpn_addresses_or_with_any_network_all() {
        let interfaces: Vec<(String, IpAddr)> = [
            ("wlan0", "192.168.1.50"),
            ("tun0", "10.8.0.6"),
            ("tun0", "fd00::6"),
            ("rmnet_data0", "100.70.1.2"),
        ]
        .iter()
        .map(|(n, ip)| ((*n).to_owned(), ip.parse().unwrap()))
        .collect();
        let shown = |any| {
            reachable(&interfaces, any)
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
        };
        // A carrier's 100.64.0.0/10 address is listed as Tailscale's: the
        // token still guards it, as docs/design.md says.
        assert_eq!(shown(false), ["10.8.0.6", "100.70.1.2"]);
        assert_eq!(shown(true), ["192.168.1.50", "10.8.0.6", "100.70.1.2"]);
    }

    #[test]
    fn falls_back_to_the_routed_address_when_none_are_listed() {
        let wifi: IpAddr = "192.168.1.51".parse().unwrap();
        // Termux: Android keeps apps from listing interfaces.
        let found = or_routed(Vec::new(), || Some(wifi));
        assert_eq!(reachable(&found, true), [wifi]);
        // Unnamed, it never counts as a VPN.
        assert_eq!(reachable(&found, false), Vec::<IpAddr>::new());
        // A listed interface wins, and the route isn't asked.
        let listed = vec![("wlan0".to_owned(), wifi)];
        assert_eq!(or_routed(listed.clone(), || unreachable!()), listed);
    }

    const TEST_TOKEN: &str = "ABCD-1234-ABCD-1234-ABCD-1234";

    /// Serves MCP on an ephemeral loopback port, with a certificate in a
    /// fresh directory named for `name`; returns the port.
    async fn test_server(name: &str) -> u16 {
        let dir = std::env::temp_dir().join(format!("tabdeputy-mcp-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (config, fingerprint) = tls::server_config(&dir, false).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let bound = Bound {
            listener,
            listener6: None,
            token: TEST_TOKEN.to_owned(),
            fingerprint,
            tls: TlsAcceptor::from(config),
            plain: Plain::Loopback,
        };
        tokio::spawn(bound.run());
        port
    }

    /// Sends `request` over a new loopback connection and returns the
    /// connection, with what came back before the reply's body.
    async fn exchange(port: u16, request: &str) -> (TcpStream, String) {
        use tokio::io::AsyncReadExt;
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            let read = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut byte))
                .await
                .expect("a reply")
                .unwrap();
            assert_eq!(read, 1, "closed before the reply's headers");
            head.push(byte[0]);
        }
        (stream, String::from_utf8(head).unwrap())
    }

    /// Whether the other end closes `stream` within two seconds, after
    /// whatever it still sends.
    async fn closes(stream: &mut TcpStream) -> bool {
        use tokio::io::AsyncReadExt;
        let mut sink = vec![0u8; 4096];
        loop {
            match tokio::time::timeout(Duration::from_secs(2), stream.read(&mut sink)).await {
                Ok(Ok(0) | Err(_)) => return true,
                Ok(Ok(_)) => {}
                Err(_) => return false,
            }
        }
    }

    #[tokio::test]
    async fn a_refused_request_closes_its_connection() {
        let port = test_server("refused").await;
        let (mut stream, head) = exchange(
            port,
            "POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n",
        )
        .await;
        assert!(head.starts_with("HTTP/1.1 401"), "{head}");
        assert!(closes(&mut stream).await, "kept open after a 401");
    }

    #[tokio::test]
    async fn idle_connections_make_room_for_agents() {
        let port = test_server("idle").await;
        let mut idle = Vec::new();
        for _ in 0..200 {
            idle.push(TcpStream::connect(("127.0.0.1", port)).await.unwrap());
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        let body = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}"#;
        let request = format!(
            "POST /mcp HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TEST_TOKEN}\r\n\
             Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n\
             Content-Length: {}\r\n\r\n{body}",
            body.len()
        );
        let (_, head) = exchange(port, &request).await;
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        assert!(closes(&mut idle[0]).await, "the oldest idle one was closed");
    }

    fn request(headers: &[(&str, &str)], path: &str) -> Request<()> {
        let mut builder = Request::post(path);
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        builder.body(()).unwrap()
    }

    fn status(request: &Request<()>) -> Option<StatusCode> {
        refusal(request, "ABCD1234").map(|r| r.status())
    }

    #[test]
    fn refuses_without_the_token_or_from_a_web_page() {
        let auth = ("authorization", "Bearer abcd-1234");
        assert_eq!(status(&request(&[auth], "/mcp")), None);
        assert_eq!(
            status(&request(&[], "/mcp")),
            Some(StatusCode::UNAUTHORIZED)
        );
        assert_eq!(
            status(&request(&[("authorization", "Bearer ABCD1235")], "/mcp")),
            Some(StatusCode::UNAUTHORIZED)
        );
        assert_eq!(
            status(&request(&[("authorization", "ABCD1234")], "/mcp")),
            Some(StatusCode::UNAUTHORIZED)
        );
        assert_eq!(
            status(&request(
                &[auth, ("origin", "https://evil.example")],
                "/mcp"
            )),
            Some(StatusCode::FORBIDDEN)
        );
        assert_eq!(
            status(&request(&[auth], "/other")),
            Some(StatusCode::NOT_FOUND)
        );
    }
}
