# tabdeputy privacy policy

tabdeputy is a browser extension and a program that runs on your computer. Together they let an AI agent that you run (an MCP client such as Claude Code) work in your browser, on the websites you allow.

## What tabdeputy reads

Only on a website you have allowed, and only when your agent asks, the extension reads what the agent needs for the task: the page's text and structure, the address and title of the tab, and, if you turn them on in tabdeputy's options, screenshots, the page's console messages and a record of its network requests (with passwords and cookies hidden). It types, clicks and submits forms on the agent's behalf. On a website you have not allowed, it reads nothing, and the agent sees no address or title for that tab.

## Where it goes

The extension sends what it reads only to the tabdeputy program on the same device: through the browser's native messaging, or on Firefox for Android, which has none, over a local connection to the tabdeputy app or `tabdeputy serve`. That program passes it to the agent you connected to it. If you let an agent on another computer connect (`tabdeputy serve --mcp`, or the app's setting for agents), it goes to that computer, over your Tailscale network or, if you allow it, your local network. Nothing goes to Zomp or to anyone else.

Your agent may send what it receives to its AI provider. That is between you and your agent: its provider's privacy policy applies.

## What Zomp receives

Nothing. tabdeputy has no analytics, telemetry, accounts or servers of its own. Zomp does not collect, sell or share any data from it.

The only network connections tabdeputy makes on its own are to GitHub, to check for and download updates: Firefox's check for a new version of the add-on, and the `tabdeputy update` command when you run it. GitHub's privacy statement applies to those.

## What is stored

In the browser's extension storage, on your computer: the websites you allowed, tabdeputy's settings, a name you may give the browser profile, and, if you turn on allowing sites from the command line, a salted hash of your PIN (never the PIN). Removing the extension deletes them. The pairing code that lets the extension reach `tabdeputy serve` or the app, and the token agents use to connect to them, are kept in tabdeputy's data folder, or in the Android app's private storage. The tabdeputy program keeps its own files (its copy of itself, browser registrations and profile names) in its data folder on your computer: `%LOCALAPPDATA%\tabdeputy` on Windows, `~/Library/Application Support/tabdeputy` on macOS, `~/.local/share/tabdeputy` on Linux.

## Contact

Questions or problems: open an issue at https://github.com/zompinc/tabdeputy/issues.

Zomp Inc., Toronto, Canada.
