# tabhand design

Status: describes what is built, and why. Where a plan isn't built yet, it says so.

## Goal

An agent works in the browser the user already runs, signed in, on Windows, Linux and macOS, through any MCP client. v1 covers Chromium browsers (Chrome, Edge, Brave) and Firefox.

It follows [MCPSafari](https://github.com/Epistates/MCPSafari) (MIT) in what it offers and in its security posture, and reuses its extension code where the browser APIs allow. Its Swift server is macOS-only (Network.framework, CGEvent, Accessibility) and is not reused; the server is new, in Rust.

What existing tools lack, and tabhand is for:

- Default-deny per-site grants that the agent cannot give itself.
- Firefox with the user's normal profile, without restarting it with automation flags.
- Several agents sharing one browser, taking turns at the real keyboard and pointer.
- Any MCP client, no account or cloud relay.

## Architecture

```text
MCP client --stdio--> tabhand (server)  ----local IPC---->  tabhand host  <--native messaging-->  extension
MCP client --stdio--> tabhand (server)  ------------------^  (one per browser profile, started by the browser)
```

One Rust binary, `tabhand`, runs in three roles:

- `tabhand` (no subcommand): the MCP server, started by an MCP client over stdio. One process per client session.
- `tabhand host`: the native messaging host. The browser starts one for each profile whose extension calls `runtime.connectNative`. It relays between the extension and every server. A host manifest cannot pass arguments, so the binary recognises the arguments browsers start a host with (Chromium passes `chrome-extension://<id>/`, Firefox the manifest path and add-on ID) and runs as the host without the subcommand.
- `tabhand install | uninstall | doctor`: registers the native host with each browser found (registry keys on Windows, manifest files on Linux and macOS), removes it, or checks the installation without changing it.

### Why native messaging and IPC instead of a WebSocket

MCPSafari opens a loopback WebSocket and authenticates it with an HMAC challenge over a token file, which it needs because any web page can dial a loopback port and any local process can squat one. With native messaging the browser starts the host itself and only for the extension IDs listed in the host manifest, so there is no listening TCP port at all:

- Host to server uses a Unix domain socket in a `0700` per-user runtime directory, or on Windows a named pipe with a DACL for the current user only, `PIPE_REJECT_REMOTE_CLIENTS`, and `FILE_FLAG_FIRST_PIPE_INSTANCE` so nothing can pre-create it.
- The host listens and servers dial it. Each host writes a small record (pipe name, browser, profile label, pid) into the runtime directory; a server discovers hosts by reading it, and drops records whose pid is gone.
- No token and no handshake crypto. The threat model already excludes code running as the user, and the OS enforces "only this user" on the socket and pipe.
- An open native messaging port keeps a Chromium MV3 service worker alive (Chrome 105+), which a WebSocket did not reliably do before Chrome 116.

Costs, and how they are handled:

- Native messages from host to browser are capped at 1 MiB. Only `upload_file` and `drop_file` send that much toward the page; they are chunked. Extension to host (screenshots, snapshots) has a far larger limit.
- Browsers installed as Snap or Flatpak on Linux run native hosts poorly or not at all (Snap Firefox needs the native messaging portal; Flatpak Chromium has no support). `doctor` detects these and says so. A loopback WebSocket with MCPSafari's handshake stays a possible fallback, not v1.
- Every browser needs its own registration: Chrome, Edge, Brave, Chromium and Firefox each read a different registry key or directory. `install` handles the known ones and `doctor` lists what it found.

### Firefox for Android: `tabhand serve`

Firefox for Android has no native messaging, so there the host is a long-running `tabhand serve` in Termux, and the extension dials it on `127.0.0.1` (src/serve.rs, background-serve.js). Behind the transport it runs the same relay as the native host, so servers find and use it the same way.

- **The same add-on:** Firefox for Android installs the desktop Firefox build, `nativeMessaging` and all (checked on Firefox 162), so there is one signed add-on and one update feed. Without `runtime.connectNative` the extension uses `tabhand serve` (background-bridge.js), and the options page shows the Connection settings.

- **Transport:** a server-sent event stream (`GET /events`) for messages to the extension, and a `POST /msg` for each message from it, sent one at a time to keep their order. A WebSocket does not work: Firefox 153 for Android upgrades `ws://127.0.0.1` and `ws://localhost` from an extension to TLS, even with HTTPS-Only mode off. Plain HTTP is not upgraded.
- **Authentication:** any app on the device can dial a loopback port, which is the case native messaging avoids, and any app can listen on it while tabhand isn't running (after a reboot, a Stop, or Android ending the app). So the pairing code, 120 random bits that `tabhand serve` prints and the user enters in the options page, is never sent: each side proves it knows it with an HMAC-SHA256 keyed with it, over the port as well, so an app on another port can't pass proofs between the two and sit in the middle. The extension sends a random nonce to `/hello`; tabhand answers with a challenge and its proof over both, and the extension goes no further unless it checks out. A challenge carries its own time and a tag made with a key tabhand keeps in memory, so tabhand stores none until it is answered, and asking for many pushes none out. The extension then opens `/events` with its own proof over the challenge, which tabhand accepts once. The stream's first event names the session with tabhand's proof over it, in case another app took the port between the two connections, and later requests carry that session id, which only the stream reveals. An app holding the port learns neither the code nor anything it can replay. A message's body is read only once its session checks out. When more than 32 connections are still sending their headers, the oldest is closed, so holding connections open can't lock the extension out. Before all that, a request is refused unless its `Host` is loopback (against DNS rebinding) and any `Origin` is an extension (`moz-extension://`), so a web page in any browser on the device can't use it even with the code.
- **Sessions:** the event stream opens a session, named by a random id the server sends first, and each POST names it. A new stream replaces the previous session, so one browser at a time.
- **MCP over HTTP:** `tabhand serve --mcp` also serves MCP itself (src/mcp_http.rs, rmcp's Streamable HTTP server on hyper), so an agent on another computer needs no SSH server on the phone. Its bridge reads the same host records, so it sees the browser `tabhand serve` hosts (and any other host on the device). The port is reachable from the network, so every request needs `Authorization: Bearer <token>`, a second 120-bit code kept in `mcp-token` and compared in constant time; a request with an `Origin` (a web page) is refused first. rmcp's `Host` check is off, as agents reach the phone by whatever name it has; the token is what keeps others out. It is plain HTTP, so by default a connection is accepted only if it arrived on loopback or on a VPN, whose traffic is encrypted; `--any-network` lifts that. A VPN address is one on an interface whose name says so (`tun`, `tap`, `wg`, `utun`, `tailscale`, `zt`, or on Windows an adapter named for its VPN), which covers every VPN app on Android, as each gets a `tun` device from `VpnService`; or one of Tailscale's ranges (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`), wherever its interface goes by another name. Interfaces are listed for each connection, so a VPN that starts later counts. Some mobile carriers also hand out `100.64.0.0/10` addresses, where the token alone protects it. The check is on the address a connection was sent to, not the network it came in on: Linux and Android answer for any of their addresses on every interface, so a device on the same Wi-Fi that sends to the VPN address directly is let through, and then only the token keeps it out. The VPN's job here is to keep the token and traffic off the air for the agent's own connection, which it still does.
- **On a desktop:** `tabhand serve --mcp` also lets an agent on another computer use a desktop's browsers, since its bridge reads the native hosts' records too; no add-on dials it there, so the pairing code goes unused. It has to run in the user's desktop session, where trusted input can reach the screen and see which window is in front. On Windows, a logon task runs it under `conhost --headless`, as tabhand is a console program and a visible console window would stop it when closed (README).
- **Lifetime:** Firefox for Android stops running add-ons about a minute after it leaves the screen, and resumes when it returns; the reconnect alarm then dials again. Agents can use the browser only while Firefox is in front. While connected, the extension calls `/status` every 20 s; once it has been silent for 45 s, a request it doesn't answer within 5 s gets `browser_paused` from `tabhand serve` (src/host.rs), asking the user to bring Firefox back, instead of the bridge's 30 s timeout.
- **Navigation:** as a navigation starts, Firefox for Android reports the page being left as loading and then complete, about 10 ms apart, while `tabs.get` still says loading. A complete event therefore counts as the end of a load only if the tab agrees (`waitForTabLoad`, `waitForLoadComplete`); otherwise `navigate` answered with the page it left.
- **Not available on Android:** `runtime.connectNative`, `debugger`, `tabGroups` and `windows`, so no trusted input, network details, tab groups or window resizing. `tabs.captureVisibleTab` works only for the tab on screen.

### The Android app

The tabhand app (`android/`) runs `tabhand serve --mcp` without Termux, for people who would never install it. It is a thin Kotlin shell around the same Rust code:

- **The Rust side:** the crate is a library (`src/lib.rs`) with a thin binary (`src/main.rs`). For Android, Gradle runs cargo-ndk to build it as `libtabhand.so` for arm64 and x86_64 (`rustc --crate-type cdylib`, so desktop builds make no shared library), and the app calls it through JNI (`src/android.rs`): start, stop, version and the connected browsers. `serve` binds before it runs, so a port in use comes back as an error the app shows. Loading a library, rather than running a bundled executable, keeps clear of Play's rules on executing code.
- **Lifetime:** a foreground service of type `specialUse` keeps the process alive with the app in the background, with an ongoing notification and a Stop button. It holds a partial wake lock, so agents are answered with the screen off, and returns `START_STICKY`, so Android restarts it if it kills the process. The app links to the battery settings, where the user can lift Android's restrictions; asking for the exemption directly needs a permission Play reserves for few apps.
- **Files:** the app gives the library its files directory as the data directory (`paths::set_data_dir`), and reads the pairing code and token from there to show them. New code or token: delete the file and restart.
- **Version:** Gradle computes it the way Nerdbank.GitVersioning does (version.json, then the commit height), so the app, the binary and the extension agree; the version code is `major * 10^7 + minor * 10^5 + height`.
- **Signing:** releases sign the APK and the Play bundle with one key from the repository's secrets, uploaded to Play as the app signing key, so an APK from a release and the app from Play are interchangeable.
- **Addresses:** the app lists the device's IPv4 addresses on a VPN (or with any network allowed, all of them) for agents, from the same Rust code that decides which connections to accept (`Native.addresses`). tabhand listens on IPv6 only for loopback.

One MV3 source tree, built into a Chromium package and a Firefox package that differ in the manifest and in a thin shim (`chrome.*` vs `browser.*`, service worker vs event page).

- Language: plain JavaScript checked by `tsc --checkJs`, the way MCPSafari's is, so its files port with small diffs. TypeScript proper can come later.
- Built with a small script (no bundler needed at first); output under `artifacts/`.
- Distribution: Chrome Web Store, Edge Add-ons and addons.mozilla.org. Until then, load unpacked (Chromium) or as a temporary or self-signed add-on (Firefox). The extension ID is pinned with a `key` (Chromium) and `browser_specific_settings.gecko.id` (Firefox) so the host manifest can name it. The Chrome Web Store gives its listing its own ID (`fefhemmcbnjlepepdgdldmemplebbcmc`, published by Zomp, contact dev@zomp.com), since the store package has no `key`; `tabhand install` allows both IDs.

Ported from MCPSafari with little change: snapshot and element UIDs, targeting by UID, CSS, text or coordinates, React-aware form filling, shadow DOM and iframe routing, dialog interception, console capture, URL and field redaction, result size caps, and the checking of everything that comes back from the page world.

Rewritten: the bridge (native port instead of WebSocket), website-access tracking (the browser answers this directly, see below), and screenshots.

### Installing and updating

`tabhand install` copies the binary into the data directory and registers that copy with every browser, so the registration doesn't depend on where the download was unpacked. `tabhand update` replaces that copy with the latest release's, after checking it against `SHA256SUMS`.

A package manager keeps its own copy and its own updates. Its install script runs `tabhand install --managed-by <scoop|winget|chocolatey>` after each install or upgrade, which registers as usual and records the package manager in the data directory's `managed-by`. `tabhand update` then refuses and names the package manager's command, so the two don't replace each other's files; a plain `tabhand install` clears the record, and `uninstall` removes it.

A distribution that builds tabhand from a source archive, with no git history, sets `TABHAND_VERSION` for the version and `TABHAND_PACKAGE_MANAGER` (such as `termux`) for the manager that owns updates; both are read at build time, and `--no-default-features` then leaves out the git reader (libgit2 and zlib, which don't cross-compile for 32-bit Android), so `tabhand update` refuses and names `pkg upgrade tabhand` without any file being written.

winget runs no script after installing a portable package, so `tabhand install` notices when it runs from winget's package folder (`%LOCALAPPDATA%\Microsoft\WinGet\Packages`) and records winget itself. The user runs it once after installing and again after each `winget upgrade`, which `tabhand update` says; until then the browsers keep the older copy, and `tabhand doctor` warns when the copy it runs from differs from the one the browsers use.

The Chocolatey package (packaging/chocolatey) downloads the release's Windows zip, checks it against the SHA-256 the release workflow packed in, and runs `tabhand install --managed-by chocolatey`; its uninstall script runs `tabhand uninstall`, and an upgrade just installs over the old copy. Chocolatey runs elevated, and the registration is per user, so it goes to whoever ran `choco`.

## Input

Every interaction tool has two modes. Synthetic is the default; `trusted: true` asks for real input.

|                            | Synthetic (default)                | `trusted: true` on Chromium                         | `trusted: true` on Firefox     |
| -------------------------- | ---------------------------------- | --------------------------------------------------- | ------------------------------ |
| How                        | DOM events from the content script | CDP `Input.dispatch*` through `chrome.debugger`     | Native OS input                |
| `isTrusted`                | false                              | true                                                | true                           |
| Needs the browser in front | No                                 | No                                                  | Yes, and the user idle for 5 s |
| Moves the user's pointer   | No                                 | No                                                  | Yes                            |
| Visible sign               | None                               | "started debugging this browser" bar while attached | The pointer moving             |

- Synthetic input covers most forms and buttons. Trusted input is for pages that check `isTrusted`, real `:hover`, and keyboard shortcuts.
- On Chromium the debugger attaches to one tab only for the call that needs it and detaches after 30 s without use, so the bar shows only while trusted input or network capture is in use. A tab being recorded for `debugger: true` reads is held for 5 minutes after the last use instead; detaching ends the recording and discards it. Closing the bar detaches, and that tab refuses trusted input (`trusted_input_stopped`, `ask_user`) until it loads another page.
- The Chromium build asks for `debugger` at install, because Chrome refuses it as an optional permission. Install therefore warns that the extension can read and change data on all sites. tabhand uses the debugger only after the user turns on trusted input in the options page (off by default), and turning it off detaches every tab at once.
- Trusted input reaches the top frame only; an element in an iframe is refused with a hint to use synthetic input. Trusted typing sends one key per character and is capped at 1000 characters. Where the browser allows only one debugger, a tab with DevTools open refuses with `debugger_busy`; Chrome 160 lets both attach.
- Firefox has no `debugger` API, so trusted input there goes through the OS, as MCPSafari does on macOS:
  - It is off until the user turns it on in the options page ("Let agents use the real mouse and keyboard"), and only the active tab of the focused window takes it.
  - The extension answers a trusted call with a plan (a pointer action at screen points, or key steps); the server (`src/native`) checks and sends it. A click or key is wrapped in the same load watch as synthetic input: `native_arm` before the server sends anything, `native_settle` after, so the result still says where the page went.
  - Windows: `SendInput`; idle from `GetLastInputInfo`; locked session (input desktop other than `Default`) refused. Per-monitor DPI aware, so every coordinate is in physical pixels. The browser's process, which the window checks compare against, is the host's parent: the browser starts it.
  - After moving the pointer the server asks the page where its last trusted `mousemove` landed, and stops (`native_input_misaligned`) unless it is within 2 CSS px of the aim. A click or drag puts the pointer back where it was; a hover leaves it.
  - Before typing, the server taps Shift until the page counts a trusted `keydown`, for up to a second, and stops (`native_input_keys_elsewhere`) if none arrives. Right after a load Firefox drops the first real keys it gets, and its address bar or a panel can hold the keyboard. A keyboard in a frame is not checked: the top document doesn't see its keys.
  - Printable characters go as Unicode text (`KEYEVENTF_UNICODE`), so the user's keyboard layout doesn't change what is typed; named keys and shortcuts go as virtual keys.
  - macOS: `CGEvent`; idle from `CGEventSourceSecondsSinceLastEventType`; needs Accessibility permission. Designed for, but untested: there is no Mac to test on.
  - Linux X11: XTest; idle from the screen saver extension, whose "on" state also counts as locked (X11 lockers drive it). The window in front is the window manager's `_NET_ACTIVE_WINDOW` (the focus window without one), and the process behind a window its `_NET_WM_PID`. X11 sends keycodes, not characters, so a character the keyboard map lacks is typed by mapping a spare keycode to it for the moment, as xdotool does, and the keycode is emptied again after the call. Not every locker drives the screen saver extension (xfce4-screensaver doesn't), but every one grabs the keyboard, and XTest input follows a grab, not the focus. So at the start and at each re-check the server tries to grab the keyboard (and the pointer, unless its own drag holds the button), lets go at once, and refuses with `native_input_grabbed` while another program holds one: a locker, an open menu or a dialog.
  - Linux Wayland: not in v1. It needs the RemoteDesktop portal (libei), which asks the user each session. A trusted call in a Wayland session is refused with `native_input_unsupported`, saying why.
  - Page coordinates map to the screen through `window.mozInnerScreenX/Y` and `devicePixelRatio`. Before posting, the server checks that the browser window is in front and that the target point lies in it.
  - One cross-process lock (a file lock in the runtime directory) so two servers never drive the pointer or keyboard at once; 30 s wait, then a retryable `native_input_busy`. Typing stops if the user moves the mouse.
  - Real keys reach Firefox and Windows as well as the page, so shortcuts that close, quit, switch tabs or windows, open a browser dialog or the address bar, or use the Windows key are refused (`native_key_refused`), and so are Ctrl+V, Ctrl+Shift+V and Shift+Insert, which would paste the user's clipboard into the page; CDP's keys on Chromium reach only the page and need no such list.

## Website access

- The manifest asks for no host permissions; `<all_urls>` is listed only under `optional_host_permissions`. A site is granted with `permissions.request` from the toolbar popup, which needs a user click. The agent cannot grant one: a call on an ungranted site fails with `recoveryAction: ask_user`, and the toolbar badge shows "!" on that tab.
- For a user who reaches the computer only over SSH, `tabhand allow <site>` grants from a terminal. It is off until the user sets a PIN in the options page. Each `allow` reads that PIN from the terminal (it refuses without one) and sends it to the extension, which keeps only a PBKDF2 hash and turns the feature off after five wrong PINs in a row. An agent can run commands as the user, so the PIN is what keeps it from granting itself a site; it does not stop a program that already acts as the user, which could edit the browser profile anyway. Every site, browser-internal pages and the stores can't be granted this way, nor a star over a public suffix (`*.com`, `*.co.uk`, `*.github.io`, from the public suffix list), and `disallow` needs no PIN. The browser must also let tabhand reach the site, which takes a prompt and so a click: setting the PIN asks the browser for every site at once. That widens nothing by itself, since a site still counts only once allowed through tabhand. (Chrome's "On all sites" for the content scripts is not enough: `permissions.contains` is true only for origins a prompt granted.)
- A site counts only when the user allowed it through tabhand's popup or options page (kept in `storage.local`) and the browser grants the host permission too. The browser's grant alone is not enough: Firefox 161 turned on "Access your data for all websites" for the extension by itself when it was loaded from `about:debugging`, and either browser lets the user flip host access in its own settings, which is not a choice made with agents in mind. Taking a site back in the browser's settings also drops it from tabhand's record.
- The same holds for every frame, not only the tab: allowing a page doesn't allow what it embeds. A frame from another site (a payment or sign-in frame in a shop page) is read and acted in only if its own site is allowed; a blank frame (`about:blank`, `srcdoc`) counts as the frame that made it. Snapshots and `find` leave such a frame out and list it under `unreachableFrames` with reason `frame_not_allowed`, an action aimed at it fails with that code, and `ask_human`'s copy of a field ignores it. This is checked in `sendToContentScript`, which every message to a frame goes through (src/background/background-frames.js). Each message carries the origin that was checked, and the content script refuses one meant for another (`page_changed`), so a page that navigates between the check and the message can't receive an action meant for the site it left. Screenshots and trusted clicks at a point are by pixels, so they still take in whatever the frame shows, as a person looking at the page would.
- Where the browser has not granted a site, it also enforces the refusal: `scripting.executeScript` fails and, without the `tabs` permission, `tabs.query` returns no URL or title for that tab. Tab listings withhold the URL and title of any tab tabhand doesn't count as granted, whatever the browser hands over.
- `chrome.debugger` is not limited by host permissions, so the extension checks the grant itself before every CDP call, detaches when a debugged tab navigates to an ungranted origin, and ignores CDP events from ungranted frames: a request is recorded only if the document that made it is on a granted site, and the browser's messages about a request it left out are dropped too.
- Always refused, granted or not: browser-internal pages (`chrome://`, `edge://`, `about:`, `moz-extension://`, `chrome-extension://`), the browser's own extension store (each browser keeps extensions off its own store, and tabhand refuses no more than that: in Firefox, the Chrome Web Store is an ordinary site the user may allow), the browsers' password and settings pages, and `file:` URLs unless the user turns them on.
- A grant from the popup lasts until it is removed. One from the command line lasts until the browser restarts (it is kept in session storage), or with `--always` until it is removed. The options page lists grants and removes them.

## Threat model

In scope:

- A web page, a remote host or another user's process getting tabhand to act or to return data without a grant.
- Reaching a site, tab or browser-internal page the user has not allowed.
- Secrets in tool results past the redaction rules (ported from MCPSafari: password and card fields, secret-named URL parameters, userinfo). The rules cover every way a result carries page content:
  - `read_page`'s HTML comes from a copy of the page made in an inert document (nothing on it loads or runs), redacted before it is cut to length: secret fields' values (React writes them into the `value` attribute) and any attribute mirroring one, every hidden field's value, meta tags and attributes named like a secret (`csrf-token`), event handlers and page-state attributes (`srcdoc`, `hx-headers`, Inertia's `data-page`), and the text of scripts and `noscript` are taken out, and URL secrets in every attribute are redacted, whatever the scheme or JSON escaping. `find` gives no text for a script, style or `noscript` it selects. The URL redactor (url-redaction.js) is shared by the background and the content script for this.
  - A screenshot's tab URL, and so the URL `ask_human` reports, is redacted. The page's console messages, in `read_console` and in a trace, and HTTP/2's `:path` header lose their URL secrets, and so do attribute values in a trace; secret meta tags and data attributes changing in a trace are reported without their values.
  - Nothing an agent chooses is matched against unredacted text: `read_console`'s `pattern`, like `read_network`'s `urlPattern`, runs in the background on the text it will report. A selector can't test the value of an attribute that can hold a secret (`input[value^="a"]`), nor part of any attribute's value except those that name and label things (`id`, `class`, `aria-*`), which would read a secret a character at a time; comments and escapes in the selector are read as CSS reads them.
- Prompt injection from page content. MCPSafari puts it out of scope; it is the main real-world risk of acting in signed-in sessions, so tabhand limits what an injected instruction can do even though it cannot stop one being read:
  - Navigation (`navigate`, `tabs_create`) only to granted origins by default, so text read on one site cannot be sent to another in a URL. An options switch allows navigation anywhere, with a warning. Links a granted page itself follows are the site's behaviour and are allowed. `navigate` also needs the tab it acts on: `goto` and `reload` work on a granted tab or one an agent opened, never on a tab the user opened on a site they haven't allowed, which may hold unsaved work.
  - `javascript_tool` is off by default. Arbitrary script in a signed-in page can read anything and `fetch` anywhere; the user turns it on per profile. In Chromium the code runs through the `userScripts` API (`userScripts.execute`, Chrome 135+), the only way the Chrome Web Store allows an extension to run code that is not in its package, so the browser's "Allow User Scripts" switch for tabhand must be on too. Which form the code takes is settled by compiling it, never running it, in a user-script world of tabhand's own; it then runs once in the page's world, where the page's CSP does not block the injection. Firefox compiles it with `Function` (background-javascript-eval.js), in the page's world only: on a page whose CSP forbids that, the call is refused rather than run in the content scripts' isolated world, which holds tabhand's own APIs and `storage.local`. The Chromium package carries none of that file.
  - No tool reads cookie values, saved passwords, autofill data, history or bookmarks. `clear_cookies` only returns a count.
  - The agent cannot change grants or settings; only a click in the extension's UI does, or `tabhand allow` with the PIN set there.
  - `upload_file` and `drop_file` read only the files a call names, and never one in tabhand's own directories, where the MCP token and pairing code are. Over MCP over HTTP they read no path at all (see Files).
  - A visible "agent active" badge on tabs an agent is using, and a popup button that disconnects every server for this browser profile until the user reconnects them.

Out of scope:

- Code already running as the user. It can drive the browser itself.
- What the MCP client and its model provider do with tool results.
- A site misbehaving after the user granted it.

## Several agents

- Each server introduces itself to every host with its `--name`, working folder and MCP client name; the popup lists connections by that label.
- Tab handles carry the profile, such as `b2t41` (host 2, tab 41), so an agent can work in a second profile.
- A tab an agent opens belongs to that server connection. `close_tab` refuses the user's tabs, and another agent's while that agent is connected; once its agent has disconnected, any agent may close it. `tabs_context` marks agent tabs with `openedBy` (`you`, `another agent (<label>)` or `an agent that has disconnected`).
- Each agent's new tabs go into a tab group titled with its label, found again by title in the tab's window, so a restarted agent with the same `--name` joins its old group. Grouping is skipped where the browser has no `tabs.group`/`tabGroups` API, and a failure never fails the call.
- Mutating calls from one server run one at a time; read-only calls run alongside. Across servers, only trusted input on Firefox (the real pointer and keyboard) is serialised.

## Files

`upload_file` attaches files to a file input (or the one a `<label>` or wrapper holds) and `drop_file` drops them on an element, as MCPSafari does (src/tools/files.rs, content-io.js):

- **Where they come from:** paths on the server's computer (`filePath`, `filePaths`), or the files themselves in the call (`files`, each a name and base64 data). Over stdio the agent shares the server's computer, so its paths are its own. Over MCP over HTTP (`tabhand serve --mcp`) the agent is on another computer and a path would name a file on the browser's device, so paths are refused there and only `files` works. The same goes for where `screenshot` and `record_gif` save: over MCP over HTTP their `filePath` is refused (it could replace the user's own pictures, and on Windows a `\\server\share` path would send the user's network login to that server), and the image comes back in the result instead. A GIF too large to return (over 3 MB) is refused, and the recording stays on for the agent to discard.
- **Checks first:** every file is opened and checked before the page is asked for anything: a regular file, not in tabhand's data or runtime directory (compared after resolving links), at most 10 files, 512 MB by path or 32 MB by content. A file on disk stays open until its last chunk, and one whose size or modification time changed meanwhile is refused rather than sent as a mix of two versions.
- **Chunks:** a message to the browser is capped at 1 MiB, so `stage_files` opens a transfer in the content script of the frame holding the target, each `file_chunk` adds 512 KiB, and the action builds the files from what arrived. They wait in the content script's isolated world, out of the page's reach, and are dropped after a minute with nothing added, after a navigation, or when the action ends either way.

## Tools

The MCP tool names and shapes follow MCPSafari, so agent instructions written for it carry over. Every result has structured content and a `recoveryAction` on failure.

| Group       | Tools                                                                                                                   | Notes                                                                                                                                                                                                                                                                                        |
| ----------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Diagnostics | `status`                                                                                                                | Hosts found, browsers, profiles, versions                                                                                                                                                                                                                                                    |
| Tabs        | `tabs_context`, `tabs_create`, `close_tab`, `select_tab`                                                                | Ungranted tabs listed by handle only                                                                                                                                                                                                                                                         |
| Navigation  | `navigate`                                                                                                              | Granted origins only, by default                                                                                                                                                                                                                                                             |
| Reading     | `read_page`, `snapshot`, `find`                                                                                         | Redaction as MCPSafari                                                                                                                                                                                                                                                                       |
| Interaction | `click`, `type_text`, `form_input`, `select_option`, `scroll`, `press_key`, `hover`, `drag`, `upload_file`, `drop_file` | `trusted: true` instead of MCPSafari's `native: true`                                                                                                                                                                                                                                        |
| Dialogs     | `handle_dialog`                                                                                                         |                                                                                                                                                                                                                                                                                              |
| Screenshots | `screenshot`                                                                                                            | CDP capture when trusted input is on, else `tabs.captureVisibleTab` (which on Chromium needs every site granted). A background tab is brought forward for the capture either way: CDP captures of hidden tabs hang in Edge 158. Saved to a file by default; `inline: true` returns the image |
| Recording   | `record_gif`                                                                                                            | Frames are `screenshot` captures, so the same grants and option apply. While a recording is on, the server takes one after each action on the recorded tab and after each `run_steps` step, skipping a frame the same as the last; `stop` writes a looping GIF (`gif` crate) to a file       |
| Hand-off    | `ask_human`                                                                                                             | See "Handing a tab to the user" below                                                                                                                                                                                                                                                        |
| JavaScript  | `javascript_tool`                                                                                                       | Off by default                                                                                                                                                                                                                                                                               |
| Debugging   | `read_console`, `read_network`                                                                                          | `debugger: true` on Chromium reads a recording made through the debugger instead: every request with its status and headers (credential headers and URL secrets redacted), and the browser's own console messages. Recording starts with the first such call                                 |
| Window      | `resize_window`                                                                                                         |                                                                                                                                                                                                                                                                                              |
| Cookies     | `clear_cookies`                                                                                                         | Optional `cookies` permission                                                                                                                                                                                                                                                                |
| Utility     | `run_steps`, `wait`                                                                                                     |                                                                                                                                                                                                                                                                                              |

### Handing a tab to the user

Some things an agent must leave to the user: "I'm not a robot" and other CAPTCHAs, a login, a 2FA prompt. The user may be away from the computer, with only a phone. `ask_human` (src/tools/handoff.rs) hands them one tab without a remote desktop:

- **Two calls.** `start` returns a link at once, so the agent can send it to the user in its chat; `wait` then blocks (up to 10 minutes a call) until the user taps Done or Not now, or the link expires (10 minutes by default, at most 60). It also returns `navigated` when the tab goes to another address, as after a CAPTCHA or a sign-in, so the agent can look and, if the step is done, cancel to take the tab back without the user tapping Done; the page then says the agent took it back. A CAPTCHA solved on the same page still needs Done: tabhand can't tell it was solved, and taking the tab back on any change could pull it from under the user. One hand-off at a time per session. `ask_human` doesn't take the action lock, as the user's input goes through the other tools while it waits.
- **The page.** `start` listens on port 47392 for the hand-off's length. As with MCP over HTTP, only connections over loopback or a VPN are accepted, as plain HTTP is otherwise readable on the network. A phone's browser can't send a token header, so the link carries a one-time 120-bit code. The page shows the tab (a `screenshot` about once a second, sized for the phone's screen zoomed in twice) and sends input: a tap becomes a trusted `click` at that point in CSS pixels, and the picture scrolls like a page of the phone's own, with its native scrollbar standing for the tab's (cut off the picture), each scroll sent to the tab; pinching zooms the phone's view. A tap that puts the cursor in a text field (in any frame: a CAPTCHA's is often in one) brings up a copy of that field, with its text, in a text box of the page's own, so the user edits it with the phone's keyboard, autocorrect and all. Each change goes as a person would make it with the cursor at the end (put there first): typing what was added, backspacing what was removed, and only for an edit in the middle selecting all and typing over it, so the picture doesn't keep showing the field selected. All of it is trusted input. The copy, Done and Not now stay pinned above the keyboard, so the picture can be scrolled while typing. The keyboard's Enter is sent as Enter. The page gets the field's text from the extension's `focused_field`, but never a secret's: the link goes to the agent, which passes it on, so anything the page can fetch the agent can too. A password, card number or one-time code (the snapshot's redaction rule) comes with an empty value, and the page's copy types over it rather than adding to it.
- **A capture never waits for nothing.** A browser doesn't draw a minimized window, and a debugger capture of it never returns; each one left waiting stays queued in the page. So the page's captures restore a minimized window (the user is away), other screenshots refuse one at once, and every debugger capture gives up after 10 seconds, detaching so nothing stays queued (`page_not_drawn`). tabhand leaves the computer's screen and sleep settings alone: captures work with the screen off and in Modern Standby.
- **Input goes through the tools.** Each input is the tool call an agent would make, with `trusted`, so site grants and the trusted-input option apply as usual, and the user can only act in that tab. In Chromium, trusted input through the debugger works with the window in the background and doesn't move the real pointer; in Firefox it uses the real mouse and keyboard, so it needs the window in front.
- **Not a solver.** The tool asks the user to do what the page asks of a person; its description tells agents never to try to solve or get around a CAPTCHA themselves. Checked with Google's reCAPTCHA demo (the tick passed with no puzzle) and hCaptcha's (its image puzzle came up in the picture); a site may still refuse a browser it can tell is being driven.

## Server

- Rust, edition 2024, pinned toolchain, lints and versioning per Zomp conventions. Version from git (`nerdbank-gitversioning`), shown by `tabhand --version`, `status` and the popup.
- MCP via the official Rust SDK (`rmcp`), stdio transport. Async on `tokio`.
- IPC via the `interprocess` crate (named pipes and Unix sockets) unless it cannot set the pipe DACL, in which case `windows` directly.
- Native input via the `windows`, `core-graphics` and `x11rb` crates directly rather than `enigo`, because the idle, focus and lock checks need the same platform APIs anyway.

## Testing

- Rust unit tests beside the code; integration tests that run a server against a fake host over a real pipe or socket.
- Extension logic that does not need a browser (redaction, targeting, snapshot shaping) tested under Node.
- End-to-end on this Windows PC with Chrome, Edge and Firefox, driven through a real MCP client against a local test page set.
- CI: Windows and Linux builds and tests; macOS build only. Linux end-to-end under Xvfb with Chromium and Firefox.
- What only a person can check (debugger bar, idle wait, grant prompts) goes in `docs/manual-tests.md`.

## Milestones

1. Skeleton: Rust workspace, `install`/`doctor` for Chrome, Edge and Firefox on Windows, native host relaying to one server, extension that connects and answers `status` and `tabs_context`.
1. Port the reading and synthetic interaction tools from MCPSafari; grants and the popup.
1. Chromium trusted input, screenshots, console and network through CDP.
1. Several agents: discovery of several hosts, tab ownership, tab groups.
1. Firefox native input on Windows, then Linux X11. The macOS build is deferred, with no Mac to test on.
1. CI (`.github/workflows/ci.yml`: checks on Windows and Linux, and the Linux container end to end), then release packaging per OS and store listings.

## Open questions

- Store publishing accounts for Edge and AMO, and their publisher names (the Chrome Web Store's is Zomp).
- Whether `file:` access and "navigate anywhere" belong in v1 at all.
- Firefox tab groups from extensions (feature-detected; to verify in Firefox 161); Firefox event-page lifetime with an open native port (believed to stay alive; to verify).
