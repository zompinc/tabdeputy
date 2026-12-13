//! `tabhand serve --mcp`: MCP over HTTP (Streamable HTTP), so an agent on
//! another machine can use the browser this `tabhand serve` hosts without an
//! SSH server on the device. It serves the same tools as the stdio server,
//! through the same bridge, so the browser sees it as one more MCP server.
//!
//! The endpoint is reachable from other machines, so every request must carry
//! the token this prints, as `Authorization: Bearer <token>`. Plain HTTP would
//! show that token to anyone on the same network, so by default connections
//! are accepted only on loopback and Tailscale addresses, where traffic is
//! encrypted; `--any-network` lifts that. Requests from web pages (any with an
//! `Origin` header) are refused before the token is checked.

use std::{
    convert::Infallible,
    net::{IpAddr, Ipv6Addr},
    sync::Arc,
};

use anyhow::{Context, Result};
use bytes::Bytes;
use http::{HeaderValue, Request, Response, StatusCode, header};
use http_body_util::{BodyExt, Full, combinators::BoxBody};
use hyper::{body::Incoming, server::conn::http1, service::service_fn};
use hyper_util::rt::TokioIo;
use rmcp::transport::streamable_http_server::{
    StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
};
use tokio::net::TcpListener;
use tower_service::Service as _;

use crate::{bridge::ServerIdentity, mcp::TabhandServer, serve};

/// The path the MCP endpoint is served at.
const PATH: &str = "/mcp";

type Reply = Response<BoxBody<Bytes, Infallible>>;

/// How `tabhand serve` offers MCP over HTTP.
#[derive(Debug, Clone, Copy)]
pub struct Options {
    /// The port to listen on, on every address.
    pub port: u16,
    /// Accept connections on any address, not only loopback and Tailscale.
    pub any_network: bool,
    /// Make a new token; the old one stops working.
    pub new_token: bool,
}

/// MCP over HTTP, listening and ready to run.
pub struct Bound {
    listener: TcpListener,
    listener6: Option<TcpListener>,
    token: String,
    any_network: bool,
}

/// Reads or makes the token and takes the port.
///
/// # Errors
///
/// When the token cannot be read or saved, or the port is taken.
pub async fn bind(options: Options) -> Result<Bound> {
    let token = serve::saved_code("mcp-token", options.new_token)?;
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
        any_network: options.any_network,
    })
}

impl Bound {
    /// Prints the address and token, for the user to copy.
    pub fn print(&self) {
        let port = self.listener.local_addr().map_or(0, |a| a.port());
        let token = &self.token;
        let reach = if self.any_network {
            "any address of this device"
        } else {
            "127.0.0.1 or this device's Tailscale address"
        };
        println!("MCP over HTTP: http://<address>:{port}{PATH}, where <address> is {reach}.");
        println!("MCP token: {token}");
        println!(
            "For example: claude mcp add --transport http tabhand http://<address>:{port}{PATH} \
             --header \"Authorization: Bearer {token}\""
        );
    }

    /// Serves until accepting a connection fails.
    ///
    /// # Errors
    ///
    /// When accepting a connection fails.
    pub async fn run(self) -> Result<()> {
        serve_mcp(self.listener, self.listener6, &self.token, self.any_network).await
    }
}

/// Accepts connections on `listener` (and `listener6`, if any) for good.
async fn serve_mcp(
    listener: TcpListener,
    listener6: Option<TcpListener>,
    token: &str,
    any_network: bool,
) -> Result<()> {
    let server = TabhandServer::new(ServerIdentity {
        name: Some("MCP over HTTP".to_owned()),
        folder: String::new(),
        client: None,
    });
    let mcp = StreamableHttpService::new(
        move || Ok(server.clone()),
        Arc::new(LocalSessionManager::default()),
        // The token, not the Host header, is what keeps others out; agents
        // reach this by whatever name or address the device has.
        StreamableHttpServerConfig::default().disable_allowed_hosts(),
    );
    let token: Arc<str> = serve::normalize(token).into();
    loop {
        let (stream, peer) = match &listener6 {
            Some(listener6) => tokio::select! {
                accepted = listener.accept() => accepted?,
                accepted = listener6.accept() => accepted?,
            },
            None => listener.accept().await?,
        };
        let local = stream.local_addr()?.ip().to_canonical();
        if !any_network && !private_route(local) {
            tracing::info!(
                "refused MCP connection from {peer} on {local}: not loopback or Tailscale"
            );
            continue;
        }
        let (mcp, token) = (mcp.clone(), Arc::clone(&token));
        tokio::spawn(async move {
            let handler = service_fn(move |request: Request<Incoming>| {
                let (mut mcp, token) = (mcp.clone(), Arc::clone(&token));
                async move {
                    Ok::<_, Infallible>(match refusal(&request, &token) {
                        Some(reply) => reply,
                        None => match mcp.call(request).await {
                            Ok(reply) => reply,
                            Err(never) => match never {},
                        },
                    })
                }
            });
            if let Err(e) = http1::Builder::new()
                .serve_connection(TokioIo::new(stream), handler)
                .await
            {
                tracing::debug!("MCP connection from {peer} ended: {e}");
            }
        });
    }
}

/// Whether a connection that arrived on `local` came over loopback or
/// Tailscale: `100.64.0.0/10` or `fd7a:115c:a1e0::/48`.
fn private_route(local: IpAddr) -> bool {
    match local {
        IpAddr::V4(ip) => {
            let [a, b, ..] = ip.octets();
            ip.is_loopback() || (a == 100 && b & 0xC0 == 64)
        }
        IpAddr::V6(ip) => {
            let s = ip.segments();
            ip.is_loopback() || (s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0)
        }
    }
}

/// Why `request` is refused, as the reply to send, or `None` to serve it.
/// `token` is normalized.
fn refusal<B>(request: &Request<B>, token: &str) -> Option<Reply> {
    if request.headers().contains_key(header::ORIGIN) {
        return Some(reply(
            StatusCode::FORBIDDEN,
            "Web pages may not use tabhand.",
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
            "Send the token tabhand serve printed as Authorization: Bearer <token>.",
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

fn reply(status: StatusCode, text: &'static str) -> Reply {
    let mut reply = Response::new(Full::new(Bytes::from_static(text.as_bytes())).boxed());
    *reply.status_mut() = status;
    reply
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_loopback_and_tailscale_addresses() {
        for ok in [
            "127.0.0.1",
            "::1",
            "100.84.148.86",
            "100.64.0.1",
            "100.127.255.254",
            "fd7a:115c:a1e0::1",
        ] {
            assert!(private_route(ok.parse().unwrap()), "{ok}");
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
            assert!(!private_route(no.parse().unwrap()), "{no}");
        }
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
