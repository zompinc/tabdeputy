//! `tabdeputy allow`, `disallow` and `allowed`: managing the sites agents may
//! use from a terminal, for a user who reaches the computer only over SSH.
//!
//! The extension decides (`background-cli-grants.ts`): it is off until the
//! user sets a PIN in its options page, and every `allow` needs that PIN,
//! which is read here from the terminal. An agent can run this command too,
//! but without the PIN it can only ask.

use std::{fmt::Write as _, io::IsTerminal as _, time::Duration};

use anyhow::{Context as _, Result, bail};
use serde_json::{Value, json};

use crate::bridge::{Bridge, HostSummary, ServerIdentity};

/// Hashing the PIN takes the extension a moment; this leaves room for a slow
/// machine.
const TIMEOUT: Duration = Duration::from_secs(30);

/// What a command asks the extension to do.
pub enum Action {
    /// Allow the sites, until the browser restarts unless `always`.
    Allow { sites: Vec<String>, always: bool },
    /// Take the sites away.
    Disallow { sites: Vec<String> },
    /// List the allowed sites.
    List,
}

/// Runs `action` against the connected browser profile `browser`, or the
/// only one connected.
///
/// # Errors
///
/// When a site can't be read, no browser or more than one is connected
/// without `browser`, `allow` has no terminal to read the PIN from, or the
/// extension refuses.
pub async fn run(action: Action, browser: Option<&str>) -> Result<()> {
    let bridge = Bridge::new(ServerIdentity {
        name: Some("tabdeputy command line".to_owned()),
        folder: String::new(),
        client: None,
    });
    let host = pick_browser(&bridge.refresh().await, browser)?;
    let params = match &action {
        Action::Allow { sites, always } => {
            let patterns = to_patterns(sites)?;
            // A PIN typed in a terminal, not piped in from a file or a script.
            if !std::io::stdin().is_terminal() {
                bail!(
                    "tabdeputy allow reads your PIN from a terminal, and there is none. Run it yourself (over SSH, `ssh -t` gives you one)."
                );
            }
            // Not worth asking for a PIN that can't be used.
            let state = call(&bridge, &host, json!({"action": "list"})).await?;
            if state["enabled"] != true {
                bail!(
                    "allowing sites from the command line is off in {}. Turn it on by setting a PIN in tabdeputy's options, at the computer.",
                    describe(&host)
                );
            }
            let pin = rpassword::prompt_password(format!(
                "PIN for allowing sites in {}: ",
                describe(&host)
            ))
            .context("reading the PIN")?;
            json!({"action": "allow", "sites": patterns, "always": always, "pin": pin})
        }
        Action::Disallow { sites } => {
            json!({"action": "disallow", "sites": to_patterns(sites)?})
        }
        Action::List => json!({"action": "list"}),
    };
    let data = call(&bridge, &host, params).await?;
    print!("{}", report(&action, &data));
    Ok(())
}

/// Sends one `cli_grant` request and returns the extension's answer.
async fn call(bridge: &Bridge, host: &HostSummary, params: Value) -> Result<Value> {
    let reply = bridge
        .request(&host.handle, "cli_grant", params, TIMEOUT)
        .await
        .map_err(|e| anyhow::anyhow!("{} ({})", e.message, e.code))?;
    Ok(match reply.data {
        Some(Value::String(text)) => serde_json::from_str(&text).unwrap_or(Value::String(text)),
        Some(value) => value,
        None => Value::Null,
    })
}

/// The browser profile to act on.
fn pick_browser(hosts: &[HostSummary], wanted: Option<&str>) -> Result<HostSummary> {
    if let Some(handle) = wanted {
        return hosts
            .iter()
            .find(|h| h.handle == handle)
            .cloned()
            .with_context(|| format!("no browser profile {handle} is connected{}", list(hosts)));
    }
    match hosts {
        [] => bail!(
            "no browser is connected: is it running, with the tabdeputy extension? `tabdeputy doctor` checks the installation"
        ),
        [only] => Ok(only.clone()),
        _ => bail!(
            "more than one browser profile is connected; name one with --browser{}",
            list(hosts)
        ),
    }
}

fn describe(host: &HostSummary) -> String {
    match &host.profile_name {
        Some(name) => format!("{} \"{name}\" ({})", host.browser, host.handle),
        None => format!("{} ({})", host.browser, host.handle),
    }
}

fn list(hosts: &[HostSummary]) -> String {
    hosts.iter().fold(String::new(), |mut out, h| {
        out.push_str("\n  ");
        out.push_str(&describe(h));
        out
    })
}

/// The match pattern for each site: `example.com` or a URL gives
/// `https://example.com/*`, `http://` is kept, and `*.example.com` covers
/// its subdomains. A port or path is dropped, since a pattern can't carry
/// them. A name such as amazon.com also brings its www form, since many
/// sites send you there and the grant would then not cover the page.
fn to_patterns(sites: &[String]) -> Result<Vec<String>> {
    let mut patterns = Vec::new();
    for site in sites {
        let pattern = to_pattern(site)?;
        let (scheme, rest) = pattern.split_once("://").unwrap_or_default();
        let host = rest.trim_end_matches("/*");
        let is_name = host.contains('.')
            && !host.starts_with("www.")
            && !host.starts_with("*.")
            && !host
                .rsplit('.')
                .next()
                .unwrap_or_default()
                .chars()
                .all(|c| c.is_ascii_digit());
        patterns.push(pattern.clone());
        if is_name {
            patterns.push(format!("{scheme}://www.{host}/*"));
        }
    }
    Ok(patterns)
}

fn to_pattern(site: &str) -> Result<String> {
    let site = site.trim();
    let (scheme, rest) = match site.split_once("://") {
        Some((scheme, rest)) => (scheme.to_ascii_lowercase(), rest),
        None => ("https".to_owned(), site),
    };
    if scheme != "https" && scheme != "http" {
        bail!("{site}: only http and https sites can be allowed");
    }
    let host = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default()
        .rsplit('@')
        .next()
        .unwrap_or_default();
    let host = host
        .split(':')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let bare = host.strip_prefix("*.").unwrap_or(&host);
    let valid = !bare.is_empty()
        && bare.split('.').all(|label| {
            !label.is_empty() && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        });
    if !valid {
        bail!("{site}: not a site name such as example.com or *.example.com");
    }
    // A star over a public suffix covers every site under it, which no one
    // means: `*.com` is every .com site, `*.github.io` everyone's pages.
    if host.starts_with("*.") && psl::suffix_str(bare) == Some(bare) {
        bail!("{site}: covers every site under {bare}; name one, such as *.example.{bare}");
    }
    Ok(format!("{scheme}://{host}/*"))
}

/// What the extension did, for the person at the terminal.
fn report(action: &Action, data: &Value) -> String {
    // Writing to a String can't fail, so the results of writeln! are ignored.
    let mut out = String::new();
    let strings = |key: &str| -> Vec<String> {
        data[key].as_array().map_or_else(Vec::new, |a| {
            a.iter().filter_map(|v| v.as_str()).map(site_name).collect()
        })
    };
    match action {
        Action::Allow { .. } => {
            let until = if data["until"] == "restart" {
                "until the browser restarts"
            } else {
                "until you remove it"
            };
            for site in strings("allowed") {
                let _ = writeln!(out, "Allowed {site} {until}.");
            }
        }
        Action::Disallow { sites } => {
            let removed = strings("removed");
            for site in &removed {
                let _ = writeln!(out, "Removed {site}.");
            }
            for name in sites
                .iter()
                .filter_map(|s| to_pattern(s).ok())
                .map(|p| site_name(&p))
            {
                if !removed.contains(&name) {
                    let _ = writeln!(out, "{name} wasn't allowed.");
                }
            }
        }
        Action::List => {
            let grants = data["grants"].as_array().cloned().unwrap_or_default();
            if grants.is_empty() {
                out.push_str("No sites are allowed.\n");
            }
            for grant in grants {
                let name = site_name(grant["pattern"].as_str().unwrap_or_default());
                let until = if grant["until"] == "restart" {
                    " (until the browser restarts)"
                } else {
                    ""
                };
                let _ = writeln!(out, "{name}{until}");
            }
            out.push_str(if data["enabled"] == true {
                "Allowing sites from the command line is on.\n"
            } else {
                "Allowing sites from the command line is off; set a PIN in tabdeputy's options to turn it on.\n"
            });
        }
    }
    out
}

/// `https://example.com/*` as `https://example.com`, and every site as such.
fn site_name(pattern: &str) -> String {
    if pattern == "<all_urls>" || pattern == "*://*/*" {
        return "every site".to_owned();
    }
    pattern.strip_suffix("/*").unwrap_or(pattern).to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bare_name_becomes_an_https_pattern() {
        assert_eq!(to_pattern("Amazon.com").unwrap(), "https://amazon.com/*");
        assert_eq!(
            to_pattern("www.amazon.com").unwrap(),
            "https://www.amazon.com/*"
        );
    }

    #[test]
    fn a_name_also_covers_its_www_form() {
        // amazon.com sends you to www.amazon.com.
        assert_eq!(
            to_patterns(&["amazon.com".to_owned()]).unwrap(),
            ["https://amazon.com/*", "https://www.amazon.com/*"]
        );
        for site in ["www.amazon.com", "*.amazon.com", "localhost", "10.0.0.2"] {
            assert_eq!(to_patterns(&[site.to_owned()]).unwrap().len(), 1, "{site}");
        }
    }

    #[test]
    fn a_url_keeps_its_scheme_and_drops_the_rest() {
        assert_eq!(
            to_pattern("http://user@localhost:8080/path?q=1").unwrap(),
            "http://localhost/*"
        );
        assert_eq!(
            to_pattern("https://www.amazon.com/dp/B00006IFAQ").unwrap(),
            "https://www.amazon.com/*"
        );
    }

    #[test]
    fn a_leading_star_covers_subdomains() {
        assert_eq!(
            to_pattern("*.amazon.com").unwrap(),
            "https://*.amazon.com/*"
        );
    }

    #[test]
    fn a_star_over_a_public_suffix_is_refused() {
        for site in ["*.com", "*.co.uk", "https://*.github.io"] {
            assert!(to_pattern(site).is_err(), "{site} should be refused");
        }
        assert_eq!(
            to_pattern("*.example.co.uk").unwrap(),
            "https://*.example.co.uk/*"
        );
    }

    #[test]
    fn everything_else_is_refused() {
        for site in [
            "",
            "*",
            "*://*/*",
            "<all_urls>",
            "ftp://a.example",
            "a..example",
            "a.example*",
            "file:///c/x",
        ] {
            assert!(to_pattern(site).is_err(), "{site} should be refused");
        }
    }

    #[test]
    fn the_report_says_how_long_a_grant_lasts() {
        let allow = Action::Allow {
            sites: vec![],
            always: false,
        };
        let data = json!({"allowed": ["https://a.example/*"], "until": "restart"});
        assert_eq!(
            report(&allow, &data),
            "Allowed https://a.example until the browser restarts.\n"
        );
    }

    #[test]
    fn the_report_names_sites_that_were_not_allowed() {
        let disallow = Action::Disallow {
            sites: vec!["a.example".into(), "b.example".into()],
        };
        let data = json!({"removed": ["https://a.example/*"]});
        assert_eq!(
            report(&disallow, &data),
            "Removed https://a.example.\nhttps://b.example wasn't allowed.\n"
        );
    }
}
