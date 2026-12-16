# Store listings

The text for the Chrome Web Store and Microsoft Edge Add-ons listings, kept here so it changes with the code it describes. The store package is `tabdeputy-extension-<version>-chromium-store.zip` from a release: the Chromium build without the manifest's `key`, since a store gives the extension its own ID.

## Listing

- **Name:** tabdeputy
- **Summary** (132 characters at most): Let an AI agent you run work in your own browser, on the sites you allow, through the Model Context Protocol (MCP).
- **Category:** Developer Tools
- **Language:** English
- **Homepage:** https://github.com/zompinc/tabdeputy
- **Support:** https://github.com/zompinc/tabdeputy/issues
- **Privacy policy:** https://github.com/zompinc/tabdeputy/blob/master/PRIVACY.md

### Description

tabdeputy lets an AI agent work in the browser you already use: your real, signed-in profile, with your cookies, extensions and settings, instead of a separate automated browser.

It pairs with the tabdeputy program, which you install on your computer from https://github.com/zompinc/tabdeputy/releases. Your agent (any MCP client, such as Claude Code) starts tabdeputy, and tabdeputy reaches this extension through the browser's native messaging. There is no network port and no server: everything stays on your computer.

You stay in control:

- Every site is off-limits until you allow it from the toolbar button. An agent can't allow a site for itself.
- The agent works in tabs of its own, grouped and labelled, and sees no address or title of any tab on a site you haven't allowed.
- The riskier abilities are off until you turn them on in the options: opening any website, running its own JavaScript, and trusted input, screenshots and network details through the browser's debugger.
- If you reach the computer only over SSH, you can allow a site from the terminal with a PIN you set at the computer.

Requires the tabdeputy program on Windows, macOS or Linux. tabdeputy is open source (MIT).

## Single purpose

Lets an AI agent that the user runs on their own computer read and operate tabs in this browser, on the websites the user allows.

## Permission justifications

- **nativeMessaging:** The extension's only connection is to the tabdeputy program on the same computer, which relays requests from the user's AI agent. Without it the extension does nothing.
- **debugger:** Used only when the user turns on "Trusted input, screenshots and network details" in tabdeputy's options, and only on sites the user allowed. It sends clicks and key presses that pages treat as the user's own, captures screenshots, and records the tab's network requests with passwords and cookies hidden. Chrome shows its "started debugging this browser" bar while it is attached.
- **scripting:** Injects tabdeputy's own scripts into tabs on sites the user allowed, to read the page's text and structure and to click, type and fill forms for the agent.
- **activeTab:** Opening the toolbar popup shows the current tab's site, so the user can allow or remove it there.
- **tabGroups:** Puts the tabs an agent opens into a group labelled with the agent's name, so the user can see which tabs an agent is using.
- **webNavigation:** Lists a tab's frames, so the agent can read and act inside frames on allowed sites.
- **alarms:** Reconnects to the tabdeputy program every 30 seconds when it is not running, for example after the computer wakes up.
- **userScripts:** Used only for `javascript_tool`, which is off until the user turns it on in tabdeputy's options and allows user scripts in the browser: it runs JavaScript the user's agent writes in a page on a site the user allowed.
- **storage:** Keeps the sites the user allowed and tabdeputy's settings in the browser's local extension storage.
- **Host permissions:** `<all_urls>` is optional: each site is requested with the browser's own prompt when the user allows it from the toolbar button. The content scripts are declared for all sites because they must start before a page's own scripts, to capture the console messages and dialogs a page shows from its first moment; on a site the user hasn't allowed they keep what they capture inside the page and never send it anywhere.

## Data use (the stores' privacy forms)

- **Collected:** website content, and the URLs and titles of tabs on allowed sites, while the agent works there. They go only to the tabdeputy program on the user's computer, and from there to the AI agent the user connected. Nothing is sent to Zomp or any server of ours, and nothing is sold, shared for advertising, or used for credit decisions.
- **Remote code:** only through the `userScripts` API, for `javascript_tool`: the user's own agent sends code to run in a page, which needs both tabdeputy's option and the browser's "Allow User Scripts" switch. The package itself loads no code from anywhere.

## Screenshots

1280x800, in `docs/store/`: `popup.png` (the toolbar popup on an allowed site) and `options.png` (the options page).

Retake them when the popup or the options page changes, and after a rename. On Windows, from the commit of the release being uploaded, with that release installed (`tabdeputy install`): `node scripts/store-screenshots.mjs`. It builds a test extension that starts with https://example.net allowed, loads it in a headless Edge with a throwaway profile, and draws both pages at 125% in the light theme. The popup is laid over the page, since a headless browser has no toolbar. The browser's tabdeputy host gets its own data directory, so your own agents don't show in the popup. Elsewhere, pass `--browser <path>` to Chromium or Chrome for Testing: branded Chrome ignores `--load-extension`.

## addons.mozilla.org

The Firefox listing is `docs/store/amo-metadata.json`, in the shape the addons.mozilla.org API takes: name, the slug (its address, https://addons.mozilla.org/firefox/addon/tabdeputy/), summary, description, category, links, the license, and notes for Mozilla's reviewers. The release workflow sends it with each version (`scripts/sign-firefox.sh`), with the repository at that commit as the source code, and the listing on addons.mozilla.org follows it. Change the listing here, not in the Developer Hub: the next release would overwrite an edit made there.
