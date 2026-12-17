# tabdeputy

Let an AI agent work in the browser you already use: your real, signed-in Chrome, Edge, Brave or Firefox profile, on Windows, Linux and macOS, Firefox on your Android phone, and (early) Safari on macOS, through the Model Context Protocol (MCP).

tabdeputy is an MCP server plus a browser extension. Sites are off-limits until you allow them from the toolbar button, and nothing listens on the network unless you let an agent on another computer in.

Inspired by [MCPSafari](https://github.com/Epistates/MCPSafari), which does the same for Safari on macOS.

## Why tabdeputy

- **You decide which sites.** tabdeputy keeps no list of sites it won't work on: shopping, banking or anything else you use is open to agents once you allow it from the toolbar button. The only pages it refuses are the browser's own extension store, so an agent can't install extensions.
- **From your phone.** An agent running on another computer can drive Firefox on your Android phone, over an encrypted connection on your Wi-Fi or a VPN such as [Tailscale](https://tailscale.com). Talk to the agent from the couch or the park (for example, Claude Code's Remote Control in the Claude app) and watch it work in the browser in your hand.
- **Hands a tab to you when it must.** For an "I'm not a robot" check or a sign-in, the agent sends you a link, and you finish that step on your phone.

## What works where

Status: early. See [docs/design.md](docs/design.md) for the details.

|                                                                   | Chrome, Edge, Brave    | Firefox                                                           | Firefox for Android | Safari                             |
| ----------------------------------------------------------------- | ---------------------- | ----------------------------------------------------------------- | ------------------- | ---------------------------------- |
| Read pages, click, type, forms, navigate, wait, screenshots, GIFs | Yes                    | Yes                                                               | Yes                 | Yes (typing, forms, GIFs untested) |
| Trusted (`isTrusted`) input                                       | Yes, in the background | Windows, and Linux under X11, through the real mouse and keyboard | No                  | No                                 |
| File upload, dialogs, console, `run_steps`                        | Yes                    | Yes                                                               | Yes                 | Console yes, the rest untested     |
| Network details, tab groups, resizing                             | Yes                    | Yes                                                               | No                  | Resizing only                      |
| Requests with headers, browser console (`debugger: true`)         | Yes                    | No                                                                | No                  | No                                 |
| Hand a tab to you (`ask_human`)                                   | Yes                    | Where trusted input works, with the window in front               | No                  | No                                 |

The tools an agent gets: `status`, `tabs_context`, `tabs_create`, `close_tab`, `select_tab`, `navigate`, `snapshot`, `read_page`, `find`, `click`, `type_text`, `form_input`, `select_option`, `scroll`, `press_key`, `hover`, `drag`, `upload_file`, `drop_file`, `handle_dialog`, `screenshot`, `record_gif`, `ask_human`, `javascript_tool` (off until you turn it on), `read_console`, `read_network`, `resize_window`, `run_steps` and `wait`.

## Install

tabdeputy was called tabhand up to version 0.2.40. To move from it, remove tabhand first (`tabhand uninstall`, or remove its Scoop, winget or Chocolatey package), then install tabdeputy as below. The Chrome and Edge extension updates itself and keeps the sites you allowed. The Firefox add-on and the Android app are new ones: remove tabhand's and install these.

Every [release](https://github.com/zompinc/tabdeputy/releases) has the `tabdeputy` program for each platform (`tabdeputy-<version>-<target>`), the Firefox add-on (`tabdeputy-firefox-<version>.xpi`, signed by Mozilla), the Android app (`tabdeputy-android-<version>.apk`) and the extension as zip files. You need the program and the extension on the computer or phone that runs the browser.

### 1. The program

**Windows**, with one of:

```pwsh
scoop bucket add zomp https://github.com/zompinc/scoop-bucket
scoop install zomp/tabdeputy        # registers it with your browsers; scoop update tabdeputy keeps it current
```

```pwsh
winget install Zomp.tabdeputy
tabdeputy install                   # winget can't register it: run this once, and again after each winget upgrade
```

```pwsh
choco install tabdeputy             # from an administrator shell; registers it for you, choco upgrade tabdeputy keeps it current
```

Or download `tabdeputy-<version>-x86_64-pc-windows-msvc.zip`, unpack it and run `tabdeputy install`.

**Linux and macOS:** download the archive for your machine (`x86_64-unknown-linux-musl` or `aarch64-unknown-linux-musl` for Linux, `aarch64-apple-darwin` or `x86_64-apple-darwin` for macOS), unpack it and run `tabdeputy install` from the folder it unpacks to. For example, on 64-bit Intel or AMD Linux:

```sh
v=<version>   # such as 0.2.29, from the releases page
curl -LO https://github.com/zompinc/tabdeputy/releases/download/v$v/tabdeputy-$v-x86_64-unknown-linux-musl.tar.gz
tar -xzf tabdeputy-$v-x86_64-unknown-linux-musl.tar.gz
tabdeputy-$v-x86_64-unknown-linux-musl/tabdeputy install
```

`tabdeputy install` copies the program into your data folder (`%LOCALAPPDATA%\tabdeputy` on Windows, `~/.local/share/tabdeputy` on Linux, `~/Library/Application Support/tabdeputy` on macOS) and registers that copy with every installed browser, so you can delete what you downloaded. Snap and Flatpak browsers on Linux run it poorly or not at all; `tabdeputy doctor` says so.

`tabdeputy update` later replaces the installed copy with the latest release, after checking the download against the release's `SHA256SUMS`. Restart your MCP clients and browsers afterwards. When a package manager installed it, `tabdeputy update` tells you to use that instead. `tabdeputy uninstall` removes the registrations and the installed copy.

**Android:** see [Firefox for Android](#firefox-for-android). **Safari:** see [Safari](#safari).

### 2. The extension

- **Chrome, Edge, Brave:** install [tabdeputy from the Chrome Web Store](https://chromewebstore.google.com/detail/tabdeputy/fefhemmcbnjlepepdgdldmemplebbcmc) (Brave installs from it too, and Edge does once you allow extensions from other stores).
- **Firefox:** download `tabdeputy-firefox-<version>.xpi` and open it in Firefox: drag it onto a window, or choose "Install Add-on From File" in `about:addons`. It updates itself from later releases.
- **Safari:** see [Safari](#safari).

Then check it: `tabdeputy doctor` lists the registrations and each connected browser profile.

### 3. Allow sites

On a site, click the tabdeputy toolbar button and choose "Allow on this site". Agents are refused everywhere else, and can't open other sites unless you turn that on in the extension's options. Pages that can show your saved passwords, such as passwords.google.com or a password manager's vault, are never covered by "Allow every site": each needs its own click, after a warning. The options page also holds the riskier abilities, each off until you turn it on: opening any website, running JavaScript (`javascript_tool`), trusted mouse and keyboard input, and screenshots and network details.

### 4. Connect an agent

On the same computer, add the installed program to your MCP client. For Claude Code:

```sh
# Windows
claude mcp add --scope user tabdeputy -- "%LOCALAPPDATA%\tabdeputy\bin\tabdeputy.exe"
# Linux
claude mcp add --scope user tabdeputy -- ~/.local/share/tabdeputy/bin/tabdeputy
# macOS
claude mcp add --scope user tabdeputy -- ~/"Library/Application Support/tabdeputy/bin/tabdeputy"
```

For an agent on another computer, see the next section.

Each release file carries a build provenance attestation, which shows that this repository's release workflow built it and from which commit: `gh attestation verify tabdeputy-<version>-<target>.zip -R zompinc/tabdeputy`.

## Setups

### Agent on another computer

When the agent runs somewhere other than the browser, for example Claude Code on a headless Linux server while you browse on a Windows desktop or your phone, run tabdeputy as an MCP server where the browser is and connect to it with `tabdeputy remote` from the agent's computer. Files the browser downloads land where the browser is.

1. On the browser's computer, install tabdeputy and the extension as above.
1. In your desktop session there, run `tabdeputy serve --mcp`. It finds the browsers on that computer and prints its addresses, a token and its certificate's fingerprint, which it keeps for next time (`--new-token` replaces the token, `--new-certificate` the certificate). Start it in the desktop session, not over SSH: trusted input reaches only the desktop it runs in. The pairing code it also prints is for Firefox for Android; ignore it here.
1. On the agent's computer, install tabdeputy too and connect with the command it printed: `claude mcp add tabdeputy-remote -e TABDEPUTY_TOKEN=<token> -- tabdeputy remote <address> --fingerprint <fingerprint>`. The connection is encrypted, and `tabdeputy remote` trusts only the certificate with that fingerprint, so any network both computers are on will do. For an MCP client that connects by URL instead, `--plain-http` also serves unencrypted HTTP on a VPN (`http://<address>:47391/mcp`, with `--header "Authorization: Bearer <token>"`), and `--any-network` on any network, where it shows the token to anyone on it. It is always served on `127.0.0.1`, so an SSH tunnel works too: `ssh -N -L 47391:127.0.0.1:47391 <browser's computer>`, then use `http://127.0.0.1:47391/mcp`.
1. Sign in to sites yourself, in the browser, rather than giving the agent a password.

With a remote desktop (RDP, Citrix), the browser runs on the remote machine, so tabdeputy goes there, not on the thin client in front of you.

To start it at logon on Windows, without a console window, register a task in PowerShell:

```powershell
$exe = "$env:LOCALAPPDATA\tabdeputy\bin\tabdeputy.exe"
$action = New-ScheduledTaskAction -Execute conhost.exe -Argument "--headless `"$exe`" serve --mcp"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'tabdeputy serve' -Action $action -Trigger $trigger -Settings $settings
```

`Unregister-ScheduledTask 'tabdeputy serve'` removes it.

### Firefox for Android

Firefox for Android can't start a program for the add-on, so tabdeputy runs beside it on the phone, in the tabdeputy app or in [Termux](https://termux.dev), and the add-on connects to it over `127.0.0.1`:

1. Install the signed `tabdeputy-firefox-<version>.xpi` from a release, the same one as on desktop: in Firefox, Settings > About Firefox, tap the logo five times, then Settings > "Install extension from file" (under Advanced).
1. Start tabdeputy, in either of two ways:
   - **The tabdeputy app:** install `tabdeputy-android-<version>.apk` from a release and turn on Run tabdeputy. It runs in the background with a notification, and shows the pairing code, and the address, token and certificate fingerprint agents need. Let it run unrestricted in its battery settings, which the app links to. The app looks for newer releases and offers to update itself; Android asks once to let it install apps.
   - **Termux:** unpack the `aarch64-unknown-linux-musl` release into `$PREFIX/bin` and run `tabdeputy serve --mcp`. It prints a port, a pairing code, and an MCP token and fingerprint, and keeps them for next time (`--new-code` and `--new-token` replace them). `termux-wake-lock` keeps Android from stopping it.
1. In tabdeputy's options in Firefox, under Connection, enter the port (47390) and pairing code and choose Connect.
1. Connect an agent from another computer, with tabdeputy installed there: `claude mcp add tabdeputy-phone -e TABDEPUTY_TOKEN=<token> -- tabdeputy remote <phone> --fingerprint <fingerprint>` (the app's Copy claude mcp add copies it), where `<phone>` is the phone's address on a network both devices are on: your Wi-Fi, or a VPN such as [Tailscale](https://tailscale.com) to reach it from anywhere (the app lists them). The connection is encrypted, and `tabdeputy remote` trusts only the phone's certificate, by its fingerprint. A VPN must let its devices reach each other (OpenVPN needs `client-to-client`, and a company VPN usually doesn't allow it). For an MCP client that connects by URL instead, the app's "Also accept unencrypted connections" (or `--plain-http`) serves `http://<phone>:47391/mcp` on a VPN, and "on any network" (`--any-network`) anywhere, where it shows the token to anyone on it. With Termux there are two more ways: run the agent in Termux with `tabdeputy` as its MCP server, or over SSH with Termux's `sshd` and `ssh -p 8022 <phone> tabdeputy` as the command.

Agents can use the browser only while Firefox is on screen and in use: about a minute after it goes to the background, or after another app takes over in split screen, Firefox stops running add-ons until it comes back.

### Safari

Safari can't start a program for its extension either, so tabdeputy runs beside it as `tabdeputy serve`, and the extension connects to it over `127.0.0.1` with a pairing code, as on Android. There is no signed Safari app yet: a pull request's CI builds an ad-hoc signed one (`tabdeputy-safari`, for macOS 12 and later), which Safari loads only with unsigned extensions allowed.

1. Run `tabdeputy serve`. It prints a port and a pairing code, and keeps the code for next time.
1. Unzip `tabdeputy-safari.zip` into `~/Applications` and open `tabdeputy.app` once, so Safari finds the extension.
1. In Safari, Settings > Advanced: turn on "Show features for web developers". Then Settings > Developer: "Allow unsigned extensions", which asks for your password. Safari turns this off again whenever it quits.
1. Settings > Extensions: turn on tabdeputy. Open its Settings, and under Connection enter the port (47390) and pairing code and choose Connect.
1. Allow sites as on any browser: Safari first asks to let tabdeputy see the site; choose "Always Allow on This Website".
1. Connect an agent over MCP: `tabdeputy serve --mcp` also prints an MCP address and token, as in [Agent on another computer](#agent-on-another-computer).

### Handing a tab to you

Some steps an agent must leave to you: an "I'm not a robot" check, a sign-in, a 2FA prompt. With `ask_human`, the agent sends you a link in its chat; open it on your phone to see the tab and tap, scroll and type in it, then tap Done (or Not now). If the page moves on, as after a sign-in, the agent can take the tab back without waiting for Done.

- The link is served by tabdeputy on the browser's computer (port 47392), and like MCP over HTTP it opens only over loopback or a VPN, so your phone needs to be on the same VPN.
- Or, with a relay set (`TABDEPUTY_HANDOFF_RELAY` and `TABDEPUTY_HANDOFF_PAGE`), the link works from any network: it goes through the relay, encrypted with a key that only the link holds. The first device to tap in the page keeps it; still, keep it private until you've opened it. As on the VPN, the agent sends you the link, so only use a hand-off from an agent you trust with what you'll type.
- Your taps are trusted input, so turn on trusted mouse and keyboard input in tabdeputy's options, and allow the site.
- In Firefox the browser window must be in front. tabdeputy doesn't keep the computer awake: screenshots still work with the screen off.

### Allowing sites over SSH

When you reach the computer only over SSH, for example from a phone, allow sites from a terminal instead of the toolbar button:

1. Once, at the computer: in tabdeputy's options, set a PIN under "Allow sites from the command line", and accept the browser's prompt to let tabdeputy reach websites. tabdeputy still uses only the sites you allow.
1. Over SSH, with a terminal (`ssh -t`): `tabdeputy allow amazon.com` asks for the PIN and allows the site until the browser restarts; add `--always` to keep it. It covers `www.amazon.com` too, and `*.amazon.com` covers every subdomain.
1. `tabdeputy allowed` lists the allowed sites and `tabdeputy disallow amazon.com` removes one. With more than one browser profile connected, name one with `--browser b2` (the handle `tabdeputy doctor` shows).

Agents can run commands too. Without the PIN they can only ask, and five wrong PINs in a row turn the feature off until you set a new one at the computer. Don't type the PIN into a chat with an agent.

## How it works

On a computer, the MCP client (Claude Code, for example) starts a `tabdeputy` server for its session. The browser starts a second `tabdeputy`, the native host, when the extension asks for it, and talks to it through native messaging. The server reaches the host over a named pipe or Unix socket that only your user can open, so nothing listens on the network.

```mermaid
---
config:
  htmlLabels: false
  flowchart:
    htmlLabels: false
    wrappingWidth: 400
---
flowchart TB
  client["MCP client<br>(Claude Code)"]
  server["tabdeputy<br>(MCP server)"]
  host["tabdeputy host"]
  ext["tabdeputy extension<br>in your browser"]
  client -- "stdio" --> server
  server -- "pipe or socket" --> host
  host -- "native messaging" --> ext
```

Firefox for Android has no native messaging: the add-on can't start a program, so something on the phone has to be running already for it to connect to. That is the tabdeputy app (or `tabdeputy serve --mcp` in Termux). It plays two parts: the host the add-on connects to on `127.0.0.1`, with a pairing code, and an MCP server that agents on other computers reach over a VPN, with a token.

```mermaid
---
config:
  htmlLabels: false
  flowchart:
    htmlLabels: false
    wrappingWidth: 400
---
flowchart TB
  you(["You, on the couch<br>(Claude app)"])
  agent["Claude Code<br>on a computer"]
  app["tabdeputy app<br>on the phone"]
  addon["tabdeputy add-on<br>in Firefox<br>on the phone"]
  you -. "Remote Control" .-> agent
  agent -- "MCP over TLS<br>(token, fingerprint)" --> app
  addon -- "127.0.0.1<br>(pairing code)" --> app
```

The browser's side never leaves the phone (loopback only), and the phone answers any agent you point at it: on your desktop, a laptop, a server or the phone itself. [docs/design.md](docs/design.md) explains the rest.

## Build from source

Needs Rust (the version is pinned in `rust-toolchain.toml`; rustup installs it), Node 22.18 or later (it runs the TypeScript build scripts as they are, and the build strips the extension's TypeScript, with Node's own type stripping) and pnpm.

```sh
pnpm install                       # pre-commit hook
cargo build
node scripts/build-extension.mts   # artifacts/extension/{chromium,firefox}
```

To try a local build, run `cargo run -- install`, then load the extension: in Chrome, Edge or Brave, turn on developer mode on the extensions page and choose "Load unpacked" with `artifacts/extension/chromium`; in Firefox, open `about:debugging#/runtime/this-firefox` and choose "Load Temporary Add-on" with `artifacts/extension/firefox/manifest.json` (it lasts until Firefox restarts).

Checks to run before pushing (the pre-commit hook runs only the formatters and, when extension files change, the type check):

```sh
cargo clippy --all-targets -- -D warnings
cargo test
pnpm test                          # the extension's and the relay's tests, under Node
pnpm run typecheck                 # tsc over the extension's TypeScript, the scripts and the relay
```

Firefox's trusted input on Linux runs end to end in a container (Xvfb, Firefox, tabdeputy and the test build of the extension), with Podman or Docker, from the repo root:

```sh
podman build -f tests/linux/Dockerfile -t tabdeputy-linux-e2e .
podman run --rm tabdeputy-linux-e2e              # SCALE=2 with -e for twice the pixel density
```

`ask_human`'s relay (`relay/`) is a Cloudflare Worker. To run it and its page locally:

```sh
pnpm --filter tabdeputy-relay dev                                    # ws://127.0.0.1:8787
node scripts/build-handoff-page.mts ws://127.0.0.1:8787              # artifacts/handoff-page/index.html
```

Serve the page on `localhost` (a secure context, which its encryption needs), then run tabdeputy with `TABDEPUTY_HANDOFF_RELAY=ws://127.0.0.1:8787` and `TABDEPUTY_HANDOFF_PAGE` set to the page's address.

The Android app (`android/`) also needs JDK 17 or later, the Android SDK with the NDK that `android/app/build.gradle.kts` names, the Rust targets `aarch64-linux-android` and `x86_64-linux-android`, and `cargo install cargo-ndk`:

```sh
cd android && ./gradlew assembleGithubDebug   # app/build/outputs/apk/github/debug/app-github-debug.apk
```

A packager building from a source archive, with no git history, sets `TABDEPUTY_VERSION` to the version and builds with `--no-default-features`; `TABDEPUTY_PACKAGE_MANAGER` names the package manager that owns updates.

## License

MIT, see [LICENSE](LICENSE).
