# tabhand

Let an AI agent work in the browser you already use: your real, signed-in Chrome, Edge, Brave or Firefox profile, on Windows, Linux and macOS, and Firefox on your Android phone, through the Model Context Protocol (MCP).

tabhand is an MCP server plus a browser extension. Each MCP client starts its own `tabhand` server. The browser starts a `tabhand` native host for the extension, and servers reach it over a named pipe or Unix socket that only your user can open; there is no network port. Sites are off-limits until you grant them from the toolbar button.

Status: early. Reading pages, synthetic and trusted (`isTrusted`) input, forms, navigation, waits, screenshots, console and network capture, dialogs and `run_steps` work in Chromium browsers. Trusted input in Firefox works on Windows and on Linux under X11, through the real mouse and keyboard. File upload is next. See [docs/design.md](docs/design.md).

Inspired by [MCPSafari](https://github.com/Epistates/MCPSafari), which does the same for Safari on macOS.

## Why tabhand

- **You decide which sites.** tabhand keeps no list of sites it won't work on: shopping, banking or anything else you use is open to agents once you allow it from the toolbar button. The only pages it refuses are the browser's own extension store, so an agent can't install extensions.
- **From your phone.** With the tabhand app, an agent running on another computer drives Firefox on your Android phone over [Tailscale](https://tailscale.com). Talk to the agent from the couch or the park (for example, Claude Code's Remote Control in the Claude app) and watch it work in the browser in your hand. See [Firefox for Android](#firefox-for-android).

## How it works

On a computer, the MCP client (Claude Code, for example) starts a `tabhand` server for its session. The browser starts a second `tabhand`, the native host, when the extension asks for it, and talks to it through native messaging. The server reaches the host over a named pipe or Unix socket that only your user can open, so nothing listens on the network.

```mermaid
flowchart TB
  client["#nbsp;#nbsp;MCP client#nbsp;#nbsp;<br>#nbsp;#nbsp;(Claude Code)#nbsp;#nbsp;"]
  server["#nbsp;#nbsp;tabhand#nbsp;#nbsp;<br>#nbsp;#nbsp;(MCP server)#nbsp;#nbsp;"]
  host["#nbsp;#nbsp;tabhand host#nbsp;#nbsp;"]
  ext["#nbsp;#nbsp;tabhand extension#nbsp;#nbsp;<br>#nbsp;#nbsp;in your browser#nbsp;#nbsp;"]
  client -- "#nbsp;#nbsp;stdio#nbsp;#nbsp;" --> server
  server -- "#nbsp;#nbsp;pipe or socket#nbsp;#nbsp;" --> host
  host -- "#nbsp;#nbsp;native messaging#nbsp;#nbsp;" --> ext
```

Firefox for Android has no native messaging: the add-on can't start a program, so something on the phone has to be running already for it to connect to. That is the tabhand app. It runs the same tabhand code (as `tabhand serve`) in the background and plays two parts: the host the add-on connects to on `127.0.0.1`, with a pairing code, and an MCP server that agents on other computers reach over Tailscale, with a token. In Termux, `tabhand serve --mcp` does the same without the app.

```mermaid
flowchart TB
  you(["#nbsp;#nbsp;You, on the couch#nbsp;#nbsp;<br>#nbsp;#nbsp;(Claude app)#nbsp;#nbsp;"])
  agent["#nbsp;#nbsp;Claude Code#nbsp;#nbsp;<br>#nbsp;#nbsp;on a computer#nbsp;#nbsp;<br>#nbsp;#nbsp;in your tailnet#nbsp;#nbsp;"]
  app["#nbsp;#nbsp;tabhand app#nbsp;#nbsp;<br>#nbsp;#nbsp;on the phone#nbsp;#nbsp;"]
  addon["#nbsp;#nbsp;tabhand add-on#nbsp;#nbsp;<br>#nbsp;#nbsp;in Firefox#nbsp;#nbsp;<br>#nbsp;#nbsp;on the phone#nbsp;#nbsp;"]
  you -. "#nbsp;#nbsp;Remote Control#nbsp;#nbsp;" .-> agent
  agent -- "#nbsp;#nbsp;MCP over Tailscale#nbsp;#nbsp;<br>#nbsp;#nbsp;(token)#nbsp;#nbsp;" --> app
  addon -- "#nbsp;#nbsp;127.0.0.1#nbsp;#nbsp;<br>#nbsp;#nbsp;(pairing code)#nbsp;#nbsp;" --> app
```

Why not let the add-on connect straight to tabhand on your computer? An extension can only make outgoing connections, so tabhand would have to listen on your computer's network for the browser's side, and the add-on would need that computer to be on. With the app, the browser's side never leaves the phone (loopback only), and the phone answers any agent you point at it: on your desktop, a laptop, a server or the phone itself.

## Build

Needs Rust (the version is pinned in `rust-toolchain.toml`; rustup installs it), Node and pnpm.

```sh
pnpm install                       # pre-commit hook
cargo build
node scripts/build-extension.mjs   # artifacts/extension/{chromium,firefox}
```

Checks to run before pushing (the pre-commit hook runs only the formatters and, when extension files change, the type check):

```sh
cargo clippy --all-targets -- -D warnings
cargo test
pnpm test                          # the extension's tests, under Node
pnpm run typecheck                 # tsc over the extension's JavaScript
```

Firefox's trusted input on Linux runs end to end in a container (Xvfb, Firefox, tabhand and the test build of the extension), with Podman or Docker, from the repo root:

```sh
podman build -f tests/linux/Dockerfile -t tabhand-linux-e2e .
podman run --rm tabhand-linux-e2e              # SCALE=2 with -e for twice the pixel density
```

The Android app (`android/`) also needs JDK 17 or later, the Android SDK with the NDK that `android/app/build.gradle.kts` names, the Rust targets `aarch64-linux-android` and `x86_64-linux-android`, and `cargo install cargo-ndk`:

```sh
cd android && ./gradlew assembleDebug   # app/build/outputs/apk/debug/app-debug.apk
```

## Install from a release

Each [release](https://github.com/zompinc/tabhand/releases) has an archive of the `tabhand` binary for each platform (`tabhand-<version>-<target>`), and the extension for each browser family (`tabhand-extension-<version>-chromium.zip` and `-firefox.zip`). Unpack the binary and run `tabhand install`. For Firefox, download `tabhand-firefox-<version>.xpi` (signed by Mozilla) and open it in Firefox (drag it onto a window, or "Install Add-on From File" in `about:addons`); it updates itself from later releases. For Chromium, unzip the extension into a folder of its own and load that folder as in "Run" below.

`tabhand update` later replaces the installed copy with the latest release, after checking the download against the release's `SHA256SUMS`, and keeps the browser registrations. Restart your MCP clients and browsers afterwards. It needs `curl` and `tar`, which Windows 10 and later, macOS and Linux have.

Each file carries a build provenance attestation, which shows that this repository's release workflow built it and from which commit:

```sh
gh attestation verify tabhand-<version>-<target>.zip -R zompinc/tabhand
```

## Run

1. Register the native host with every installed browser. This copies the binary to the per-user data directory (`%LOCALAPPDATA%\tabhand` on Windows) and registers that copy:

   ```sh
   cargo run -- install
   ```

1. Load the extension:
   - Chrome, Edge, Brave: open the extensions page, turn on developer mode, choose "Load unpacked" and pick `artifacts/extension/chromium`.
   - Firefox: open `about:debugging#/runtime/this-firefox`, choose "Load Temporary Add-on" and pick `artifacts/extension/firefox/manifest.json`. A temporary add-on lasts until Firefox restarts.

1. Check it: `cargo run -- doctor` lists the registrations and each connected browser profile.

1. Allow the sites agents may use: on a site, click the tabhand toolbar button and choose "Allow on this site". Agents are refused everywhere else, and can't open other sites unless you turn that on in the extension's options.

1. Add the installed binary to your MCP client, for example Claude Code:

   ```sh
   claude mcp add --scope user tabhand -- "%LOCALAPPDATA%\tabhand\bin\tabhand.exe"
   ```

`cargo run -- uninstall` removes the registrations and the installed copy.

### Allowing sites over SSH

When you reach the computer only over SSH, for example from a phone, allow sites from a terminal instead of the toolbar button:

1. Once, at the computer: in tabhand's options, set a PIN under "Allow sites from the command line", and accept the browser's prompt to let tabhand reach websites. tabhand still uses only the sites you allow.
1. Over SSH, with a terminal (`ssh -t`): `tabhand allow amazon.com` asks for the PIN and allows the site until the browser restarts; add `--always` to keep it. It covers `www.amazon.com` too, and `*.amazon.com` covers every subdomain.
1. `tabhand allowed` lists the allowed sites and `tabhand disallow amazon.com` removes one. With more than one browser profile connected, name one with `--browser b2` (the handle `tabhand doctor` shows).

Agents can run commands too. Without the PIN they can only ask, and five wrong PINs in a row turn the feature off until you set a new one at the computer. Don't type the PIN into a chat with an agent.

### Firefox for Android

Firefox for Android can't start a native host, so tabhand runs beside it on the same device, in the tabhand app or in [Termux](https://termux.dev), and the extension connects to it over `127.0.0.1`:

1. Install the signed `tabhand-firefox-<version>.xpi` from a release, the same one as on desktop: in Firefox, Settings > About Firefox, tap the logo five times, then Settings > "Install extension from file" (under Advanced).
1. Start tabhand, in either of two ways:
   - **The tabhand app:** install `tabhand-android-<version>.apk` from a release and turn on Run tabhand. It runs in the background with a notification, and shows the pairing code, the MCP address and the token. Let it run unrestricted in its battery settings, which the app links to.
   - **Termux:** unpack the `aarch64-unknown-linux-musl` release into `$PREFIX/bin` and run `tabhand serve --mcp`. It prints a port, a pairing code and an MCP token, and keeps them for next time (`--new-code` and `--new-token` replace them). `termux-wake-lock` keeps Android from stopping it.
1. In tabhand's options in Firefox, under Connection, enter the port (47390) and pairing code and choose Connect.
1. Connect an agent from another computer over MCP: for example, `claude mcp add --transport http tabhand http://<phone>:47391/mcp --header "Authorization: Bearer <token>"`, where `<phone>` is the phone's [Tailscale](https://tailscale.com) address. Only connections over `127.0.0.1` and Tailscale are accepted, unless you allow any network (the app's checkbox, or `--any-network`), where plain HTTP shows the token to anyone on it. With Termux there are two more ways: run the agent in Termux with `tabhand` as its MCP server, or over SSH with Termux's `sshd` and `ssh -p 8022 <phone> tabhand` as the command.

Agents can use the browser only while Firefox is on screen: about a minute after it goes to the background, Firefox stops running add-ons until it comes back. Trusted input, network details, tab groups and resizing are not available on Android.

## License

MIT, see [LICENSE](LICENSE).
