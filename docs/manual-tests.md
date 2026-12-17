# Manual tests

What only a person at the machine can check. Run after changes to the area named.

## Connection (host, extension, install)

1. `cargo run -- install`, then load the unpacked extension in Chrome or Edge and in Firefox.
1. `cargo run -- doctor` lists one connected browser per loaded profile, each with its own handle (`b1`, `b2`).
1. The toolbar popup says "Connected as b1". With an MCP client running tabdeputy, the popup lists it under "Connected agents" by `--name` or folder.
1. Close the browser: within a few seconds `doctor` no longer lists it, and no `tabdeputy` host process is left running.
1. `tabdeputy update` from a build older than the latest release installs it (`tabdeputy --version` on the installed copy shows it), keeps any `--extension-id` given to `install`, and `tabdeputy doctor` passes after the browsers reconnect. From a build as new as the latest it says it is up to date; `--force` installs the release anyway.
1. `cargo run -- uninstall`, then reload the extension: the popup shows "Not connected" and the badge says "off".

## Sites with passwords

1. In the options page, click "Allow every site". Open passwords.google.com: the popup says "not allowed", shows the warning and "Allow agents here anyway", and no "Allow on this site". An agent's `snapshot` there fails with `permission_required`, and `tabs_context` withholds its URL.
1. Click "Allow agents here anyway": the popup says "allowed (a site with passwords, allowed on its own)" and `snapshot` works. The options page lists it under "Sites with passwords"; "Remove" there takes it away again, and "Remove every site" does too.
1. With the PIN set, `tabdeputy allow passwords.google.com` fails, saying only the tabdeputy button can allow it.

## Firefox for Android (`tabdeputy serve`)

1. In Termux, `tabdeputy serve` prints the port and a pairing code; run again, it prints the same code, and `--new-code` prints a new one.
1. Install the signed `tabdeputy-firefox` .xpi on Android from file. In its options, Connection shows; with no code entered, the popup says to enter the pairing code. With a wrong code, the options page says the app on the port doesn't know the pairing code. With the right one it says "Connected as b1".
1. From Termux (or over SSH), an MCP client running `tabdeputy` lists the browser, opens a tab on an allowed site and reads it.
1. With `tabdeputy serve --mcp`, `tabdeputy remote <Wi-Fi address> --fingerprint <printed>` with the printed token on another computer lists the browser. With one digit of the fingerprint changed it fails, saying the certificate differs; with a wrong token the client gets 401. An unencrypted request to the Wi-Fi address gets 403 saying to use `tabdeputy remote`, and `tabdeputy serve` logs that it refused it. With `--plain-http`, `http://<VPN address>:47391/mcp` works with the token and the Wi-Fi address still gets 403; adding `--any-network` serves it there too.
1. Put Firefox in the background for two minutes, then bring it back: within 30 seconds the popup is connected again and the agent's next call works.
1. Stop `tabdeputy serve`: the options page says it isn't running. Start it again: the extension reconnects on its own within 30 seconds.
1. Stop `tabdeputy serve` and run `nc -lk 127.0.0.1 47390` in Termux in its place. Within 30 seconds, what `nc` prints holds a `/hello?nonce=` request and never the pairing code, and the options page says the app on the port doesn't know the code.

## Safari (`tabdeputy serve`)

1. Install the `tabdeputy-safari` app from a pull request's CI, open it once, allow unsigned extensions (Settings > Developer) and turn tabdeputy on in Settings > Extensions. Its options show Connection; with `tabdeputy serve` running, the port and pairing code connect it ("Connected as b1").
1. The popup on a site shows "not allowed" and "Allow on this site". Allowing it asks Safari's own permission first; afterwards the popup says "allowed", and `tabs_context` shows the tab's URL.
1. An MCP client lists Safari in `status`, opens a tab on an allowed site, reads it, clicks, scrolls and takes a screenshot. A click with `trusted` is refused, naming Safari.
1. Leave Safari idle for two minutes: the next call works without reconnecting.

## Agent on another computer (`tabdeputy serve --mcp` on a desktop)

1. On a Windows desktop with tabdeputy and the extension installed, run `tabdeputy serve --mcp` in the desktop session. From another computer, with `tabdeputy remote` and the printed token and fingerprint, an MCP client lists the desktop's browsers, opens a tab on an allowed site, reads it and clicks.
1. A `trusted` click in Firefox while another window is in front is refused as not in front; with Firefox in front it clicks with the real mouse.
1. Register the logon task from the README, then sign out and in: `tabdeputy serve` is running with no console window, and the agent connects without anything started by hand.

## The Android app

1. Install the APK. The app shows its version, and Run tabdeputy is off. Turn it on: Android asks to allow notifications, a "tabdeputy is running" notification appears, and the app shows the pairing code and token.
1. The app lists the device's Wi-Fi address (and its VPN address, with one connected), the token and the certificate fingerprint. "Also accept unencrypted connections" shows a second checkbox, for any network; turning them on and off restarts tabdeputy.
1. Enter the pairing code in the Firefox add-on's options: it says "Connected as b1", and within a few seconds the app shows Firefox as connected.
1. From another computer with tabdeputy, paste what Copy claude mcp add copies (`tabdeputy remote` with the address, token and fingerprint) on the same Wi-Fi, with no VPN: the agent lists the browser. After New token, the old command gets 401; after New certificate, it fails saying the certificate differs, and the newly copied command works.
1. Go home and turn the screen off for five minutes. The notification is still there, and the MCP endpoint still answers. Bring Firefox back: the add-on reconnects within 30 seconds.
1. New code: the add-on is refused until the new code is entered. New token: the agent gets 401 until it is given the new one.
1. Stop, from the app or the notification: the notification goes away, and the add-on says tabdeputy isn't running.
1. Update, with the APK of an older release installed and Run tabdeputy on: opening the app shows "tabdeputy <version> is available" and Update. The first Update opens "Install unknown apps" for tabdeputy; allow it, come back and choose Update again. Android asks to confirm the update, then tabdeputy restarts on the new version by itself, with the same pairing code and token. Test a local build against a copy of a release with `-Ptabdeputy.releases=http://127.0.0.1:<port>` and `adb reverse`; a debug build installs as a separate app, `com.zomp.tabdeputy.debug`.
1. With tabdeputy running and an older version installed, a notification says a newer version is available within a minute of starting, and tapping it opens the app.

1. On a site, open the popup: it says the site is not allowed and offers "Allow on this site". An agent's `snapshot` on that tab fails with `permission_required`, and the toolbar button shows "!" on that tab.
1. Click "Allow on this site" and accept the browser's prompt: the "!" goes away, `tabs_context` shows the tab's URL and title, and the same `snapshot` works.
1. "Stop allowing this site" in the popup, or "Remove" on the options page: the next call is refused again.
1. In a tab you opened yourself on a site that isn't allowed, `navigate` with `reload` and with `goto` both fail with `permission_required` and leave the page alone. In a tab from `tabs_create` that went to such a site, `goto` to an allowed site still works.
1. Options, "Let agents open any website": off, `navigate` to an ungranted site fails with `navigation_not_allowed`; on, it loads (and the page is still unreadable until granted).
1. Options, "Let agents run their own JavaScript": off, `javascript_tool` fails with `javascript_disabled`; on, it runs on granted sites.
1. Command-line grants, over `ssh -t` from another device. With no PIN set, `tabdeputy allow example.com` fails with `cli_grants_off`. Set a PIN in the options page and accept the browser's prompt to reach websites (declining leaves it off); `tabdeputy allow example.com` asks for it without echoing, then says "Allowed https://example.com until the browser restarts.", the options page lists the site with "(until the browser restarts)", and after a browser restart it is gone. `--always` keeps it. Five wrong PINs in a row turn the feature off, and the options page shows "Off.". `echo 123456 | tabdeputy allow example.com` refuses for want of a terminal.
1. Command-line grants in Firefox: setting the PIN shows Firefox's prompt for all websites, and `allow` then works as in Chromium.
1. Popup, "Disconnect all agents": `status` from a running server lists no browser, and the popup offers "Reconnect", which brings it back.

## Automated end to end

A test build grants origins at install so no click is needed: `TABDEPUTY_TEST_ORIGINS="http://127.0.0.1/*" node scripts/build-extension.mts`. It goes to `artifacts/extension-test/` so it is never mistaken for the normal build in `artifacts/extension/`; never install it for real use. Load it with `--load-extension` in a fresh `--user-data-dir` each run: Edge disables a command-line extension when the same profile is started again.

The file checks (`tests/linux/files.mts`) run in the Linux container against Firefox. To run them against Chromium, serve `tests/linux/site` on port 47123 (`python -m http.server 47123 --bind 127.0.0.1`), start Edge or Chrome that way, and run `node tests/linux/files.mts <tabdeputy> <profile handle>`, with the handle `status` lists for that browser. It opens its tab only in that profile.

## Trusted input and screenshots (Chromium)

1. With "Trusted input, screenshots and network details" off in the options page, `click` with `trusted: true` and `screenshot` fail with `trusted_input_off`. (With "Allow every site" on, `screenshot` still works through `captureVisibleTab`.)
1. Installing the extension warns that it can read and change data on all sites and access the page debugger. Turning the switch on asks nothing more, and the same calls work. Turning it off while a tab shows the debugging bar detaches at once; Chrome hides the bar a few seconds later.
1. `click` with `trusted: true` on a granted site: the browser shows its "started debugging this browser" bar, the page sees `isTrusted: true`, and the bar goes about 30 s after the last trusted call.
1. While the bar shows, close it with its Cancel button. The next trusted call on that tab fails with `trusted_input_stopped`; after the tab loads another page, it works again.
1. Open DevTools on the tab, then make a trusted call: Chrome 160 lets both attach, so it works. A browser that allows only one debugger fails it with `debugger_busy`.
1. `screenshot` of a tab behind another in its window: the tab shows for a moment, the previous tab comes back, and the saved PNG shows the requested tab.
1. `read_network` with `debugger: true` on a granted tab: the bar shows, the answer says recording started. Reload the page and read again: the page load is listed with its status and headers, and `cookie` or `authorization` read `[redacted]`. The bar stays about 5 minutes after the last such read, not 30 s.
1. While recording, close the bar: the next `read_network` with `debugger: true` fails with `trusted_input_stopped`, and the earlier records are gone once it works again.
1. Turn the option off: trusted calls fail with `trusted_input_off` again.

## Trusted input (Firefox on Windows and Linux)

These move the real pointer and type on the real keyboard: run them when nobody needs the machine for a minute.

1. With "Let agents use the real mouse and keyboard" off in the options page, `click` with `trusted: true` fails with `trusted_input_off` and the pointer doesn't move.
1. Turn it on. With the tab in front, `click` with `trusted: true` on a button: the pointer moves onto it, the page sees `isTrusted: true`, and the pointer goes back where it was.
1. Do the same at 125% or 150% display scale, and at a page zoom other than 100%: the click lands on the button.
1. `hover` with `trusted: true` on an element with a CSS `:hover` style: the style shows and the pointer stays there.
1. `type_text` with `trusted: true` into a field, with text that has an accented letter, while the keyboard layout is not English: the field holds exactly that text.
1. Move the mouse right before a trusted call: it waits until the mouse has been still for 5 s, then runs. Keep moving it for 20 s: the call fails with `native_input_user_active`.
1. Start a long trusted `type_text` and move the mouse during it: typing stops with `native_input_interrupted`.
1. Bring another window to the front, then make a trusted call: it fails with `native_input_not_front`. Cover the target element with another always-on-top window: it fails with `native_input_covered` and nothing is clicked.
1. `press_key` with `trusted: true` and `Control+w`: it fails with `native_key_refused` and the tab stays open.
1. A trusted `click` on a link: the result says where the page went, as a synthetic click does.
1. Two agents making trusted calls at once: one runs after the other, and neither's pointer moves interleave.
1. Linux, in a real X11 desktop session (the container covers Xvfb only): with fractional scaling, the click lands; with the screen locked, a trusted call fails with `native_input_locked`; after a trusted `type_text` with an accented letter, `xmodmap -pke` shows no keycode left mapped to it.
1. Linux, in a Wayland session: a trusted call fails with `native_input_unsupported` saying Wayland isn't supported, and the pointer doesn't move.

## Files

1. `upload_file` on a real site's upload form (an image to a profile picture, an attachment to a mail draft): the site shows the file as if chosen in the file dialog.
1. `drop_file` on a site whose drop zone takes folders (Google Drive, a web mail): the file is uploaded.
1. Over `tabdeputy serve --mcp`, `upload_file` with `filePath` fails saying to send the file by content; with `files` it attaches.

## Handing a tab to the user

1. With trusted input on, have an agent call `ask_human` with action start on a page with "I'm not a robot" (Google's reCAPTCHA demo). It returns a link on the VPN address. Open it on a phone on the same VPN: the page shows the reason and the tab.
1. Tap the checkbox in the picture: it ticks in the browser. Tap a text field in the picture: a copy of it, holding its text, appears below the picture, and the phone's keyboard opens. Type, move the cursor, delete: the field on the computer follows within a second, and doesn't show its text selected while you add or delete at the end. The keyboard's Enter reaches the page as a trusted Enter. Tap the field again: the copy shows its current text. With the keyboard up, scroll the page up and type: it doesn't jump, and Done stays above the keyboard. Tap outside it: the copy goes. Scroll the picture up and down: the tab scrolls with it, the phone shows its own scrollbar, and the tab's scrollbar isn't in the picture. Pinch: the view zooms, and the tab doesn't scroll.
1. Tap a password field that already holds text: its copy appears empty, masked. Type a new password: the field on the computer holds only what you typed. `curl http://127.0.0.1:47392/h/<code>/field` on the computer meanwhile shows an empty value.
1. Buttons look pressed while held. After Done the picture and buttons go, leaving the outcome in large type.
1. Done: the agent's `wait` returns done, the page says so, and the link stops working. Repeat with Not now (not_now) and by letting it expire (expired). Then start one on a page with a link, and tap the link on the phone: `wait` returns navigated with the new address; cancel, and the phone says the agent took the tab back.
1. Minimize the browser window, then start a hand-off: the window comes back and the phone shows the tab. Leave the hand-off open past the computer's screen-off time: the screen turns off as usual and the phone keeps showing the tab.
1. Open the link from a device off the VPN, or with a wrong code: it is refused.
1. With a relay set (see the README's Build from source), start a hand-off: the relay link comes first. Open it on a phone off the VPN, on mobile data: the page shows the reason and the tab, and the address bar no longer shows the part after `#`. Tap, type and scroll as above; reload the page: it still works. Open the link on a second device after tapping on the first: the second says the link is open on another device and stops, and the first keeps working. Switch the first phone to another app for 30 seconds and back: it carries on. While a capture is slow (a heavy page), type in the copy: what doesn't reach the field is sent again with the next edit. Change one character of the key in the link and open it on a third device: the page never loads the tab.
