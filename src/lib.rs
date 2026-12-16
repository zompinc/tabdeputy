//! tabdeputy: an MCP server that lets an agent work in the user's own browser.
//! See `docs/design.md`.
//!
//! One binary runs in three roles: the MCP server (no subcommand), the native
//! messaging host (started by the browser), and the `install`, `uninstall`,
//! `doctor`, `update`, `allow`, `disallow` and `allowed` commands. `serve` runs
//! the host for a browser without native messaging (Firefox for Android).
//!
//! The binary (`src/main.rs`) only calls [`main`]; the tabdeputy Android app
//! loads this crate as a library and starts `serve` through [`android`].

#[cfg(target_os = "android")]
pub mod android;
mod bridge;
mod grant;
mod host;
mod install;
mod ipc;
mod mcp;
mod mcp_http;
mod native;
mod paths;
mod protocol;
mod remote;
mod serve;
mod tls;
mod tools;
mod update;

use clap::{Parser, Subcommand};

#[derive(Parser)]
#[command(name = "tabdeputy", version = env!("TABDEPUTY_VERSION"), about)]
struct Cli {
    /// A name for this server, shown in the extension's popup.
    #[arg(long, env = "TABDEPUTY_NAME", global = true)]
    name: Option<String>,

    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Copy this binary into the data directory and register it with every
    /// supported browser.
    Install {
        /// Another extension ID allowed to start the host (an ID containing
        /// `@` is a Firefox add-on ID). Repeatable.
        #[arg(long = "extension-id")]
        extension_ids: Vec<String>,
        /// For a package manager's install script: the package manager that
        /// owns updates, so `tabdeputy update` points to it instead.
        #[arg(long, value_enum)]
        managed_by: Option<install::PackageManager>,
    },
    /// Remove every registration and the installed copy.
    Uninstall,
    /// Replace the installed copy with the latest release from GitHub, after
    /// checking it against the release's SHA256SUMS.
    Update {
        /// Install the latest release even if this version is the same or
        /// newer.
        #[arg(long)]
        force: bool,
    },
    /// Check the installation and list connected browsers, changing nothing.
    Doctor,
    /// Allow agents to use a site, as the toolbar button does, for when you
    /// can reach this computer only over a terminal. Asks for the PIN set in
    /// tabdeputy's options, where this is turned on.
    Allow {
        /// The site: example.com, a URL, or *.example.com for its subdomains
        /// too. Repeatable.
        #[arg(required = true)]
        sites: Vec<String>,
        /// Keep the site allowed until you remove it, rather than until the
        /// browser restarts.
        #[arg(long)]
        always: bool,
        /// The browser profile, by handle (such as b2), when more than one is
        /// connected.
        #[arg(long)]
        browser: Option<String>,
    },
    /// Stop agents using a site. Needs no PIN.
    Disallow {
        /// The site, written as for allow. Repeatable.
        #[arg(required = true)]
        sites: Vec<String>,
        /// The browser profile, by handle, when more than one is connected.
        #[arg(long)]
        browser: Option<String>,
    },
    /// List the sites agents may use.
    Allowed {
        /// The browser profile, by handle, when more than one is connected.
        #[arg(long)]
        browser: Option<String>,
    },
    /// Be the host for Firefox for Android and Safari, which can't start
    /// tabdeputy: listen on 127.0.0.1 for tabdeputy's extension, which must prove
    /// it knows the pairing code this prints. Run it on the same device (in
    /// Termux on Android).
    Serve {
        /// The port, as entered in tabdeputy's options.
        #[arg(long, default_value_t = serve::DEFAULT_PORT)]
        port: u16,
        /// Make a new pairing code; the old one stops working.
        #[arg(long)]
        new_code: bool,
        /// Also serve MCP over HTTPS, on port 47391 or the one given, so an
        /// agent on another machine can connect with `tabdeputy remote`, on any
        /// network, without SSH. It needs the token and certificate
        /// fingerprint this prints.
        #[arg(long, value_name = "PORT", num_args = 0..=1, default_missing_value = "47391")]
        mcp: Option<u16>,
        /// Also serve MCP over unencrypted HTTP, for MCP clients that connect
        /// by URL, on a VPN (Tailscale, WireGuard, OpenVPN and the like).
        /// It is always served on loopback.
        #[arg(long, requires = "mcp")]
        plain_http: bool,
        /// With --plain-http, serve it on any network, not only a VPN. Outside
        /// a VPN, plain HTTP shows the token to anyone on that network.
        #[arg(long, requires = "plain_http")]
        any_network: bool,
        /// Make a new MCP token; the old one stops working.
        #[arg(long, requires = "mcp")]
        new_token: bool,
        /// Make a new certificate for MCP over HTTPS, as when its key may have
        /// been copied; agents need its new fingerprint.
        #[arg(long, requires = "mcp")]
        new_certificate: bool,
    },
    /// Connect to the browser on another device, which runs the tabdeputy app or
    /// `tabdeputy serve --mcp`, and serve its tools over stdio as tabdeputy
    /// does for this computer's browsers. The connection is encrypted, and
    /// trusts the device only if its certificate has the fingerprint given.
    /// The MCP token the device shows goes in the `TABDEPUTY_TOKEN` environment
    /// variable, not the command line, where other users of this computer
    /// could see it.
    Remote {
        /// The device's address, with the port if it isn't 47391, such as
        /// 192.168.1.51 or 100.84.1.2:47391.
        address: String,
        /// The certificate fingerprint the tabdeputy app or `tabdeputy serve`
        /// shows.
        #[arg(long)]
        fingerprint: String,
    },
    /// Run as the native messaging host. Browsers start it this way on their
    /// own; there is no need to run it by hand.
    Host,
}

/// Runs tabdeputy as its command line asks.
///
/// # Errors
///
/// When the command fails; the binary prints the error and exits with 1.
pub fn main() -> anyhow::Result<()> {
    // stdout carries MCP or native messaging, so logs go to stderr. Browsers
    // write a host's stderr to their own log.
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("TABDEPUTY_LOG")
                .unwrap_or_else(|_| "warn,tabdeputy=info".into()),
        )
        .init();

    let args: Vec<String> = std::env::args().skip(1).collect();
    let runtime = tokio::runtime::Runtime::new()?;
    if host::is_browser_launch(&args) {
        return runtime.block_on(host::run(&args));
    }

    let cli = Cli::parse();
    match cli.command {
        None => {
            let identity = bridge::ServerIdentity {
                name: cli.name,
                folder: std::env::current_dir()
                    .map_or_else(|_| String::new(), |d| d.to_string_lossy().into_owned()),
                client: None,
            };
            runtime.block_on(mcp::serve(identity))
        }
        Some(Command::Install {
            extension_ids,
            managed_by,
        }) => install::install(&extension_ids, managed_by),
        Some(Command::Uninstall) => install::uninstall(),
        Some(Command::Update { force }) => update::update(force),
        Some(Command::Doctor) => {
            if !runtime.block_on(install::doctor())? {
                std::process::exit(1);
            }
            Ok(())
        }
        Some(Command::Host) => runtime.block_on(host::run(&args)),
        Some(Command::Serve {
            port,
            new_code,
            mcp,
            plain_http,
            any_network,
            new_token,
            new_certificate,
        }) => runtime.block_on(serve::run(
            port,
            new_code,
            mcp.map(|port| mcp_http::Options {
                port,
                plain_http,
                any_network,
                new_token,
                new_certificate,
            }),
        )),
        Some(Command::Remote {
            address,
            fingerprint,
        }) => runtime.block_on(remote::run(&address, &fingerprint)),
        Some(Command::Allow {
            sites,
            always,
            browser,
        }) => runtime.block_on(grant::run(
            grant::Action::Allow { sites, always },
            browser.as_deref(),
        )),
        Some(Command::Disallow { sites, browser }) => runtime.block_on(grant::run(
            grant::Action::Disallow { sites },
            browser.as_deref(),
        )),
        Some(Command::Allowed { browser }) => {
            runtime.block_on(grant::run(grant::Action::List, browser.as_deref()))
        }
    }
}
