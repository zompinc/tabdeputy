"use strict";

// The connection to `tabhand serve`, for a browser without native messaging,
// which today means Firefox for Android (see src/serve.rs). tabhand runs in
// Termux on the same device and listens on 127.0.0.1. Messages from it arrive
// on a server-sent event stream and messages to it go out as POSTs, since
// Firefox for Android upgrades a WebSocket to localhost to TLS. Every request
// carries the pairing code `tabhand serve` printed, which the user entered in
// the options page.
//
// `connectToServe` returns an object shaped like a native port, so
// background-bridge.js treats both the same.

const SERVE_DEFAULT_PORT = 47390;

/** The port and pairing code the user entered in the options page. */
async function serveSettings() {
    const { servePort, serveCode } = await browser.storage.local.get(["servePort", "serveCode"]);
    return {
        port: Number(servePort) || SERVE_DEFAULT_PORT,
        code: String(serveCode ?? "").trim(),
    };
}

/** Saves new settings from the options page and dials with them. */
async function setServeSettings({ port, code }) {
    await browser.storage.local.set({ servePort: Number(port), serveCode: String(code ?? "").trim() });
    await restartHostConnection();
}

/** Dials `tabhand serve` with the saved settings, or throws why it can't. */
async function openServePort() {
    const settings = await serveSettings();
    if (!settings.code) {
        throw new Error("This browser reaches tabhand through the tabhand app or `tabhand serve`. Enter the pairing code it shows in tabhand's options.");
    }
    return connectToServe(settings);
}

/** Why the event stream failed, which EventSource doesn't say: ask the server. */
async function diagnoseServe(base, query) {
    try {
        const res = await fetch(`${base}/status?${query}`);
        if (res.status === 401) {
            return "tabhand refused the pairing code. Enter the code the tabhand app or `tabhand serve` shows.";
        }
        return res.ok ? "tabhand serve closed the connection." : `tabhand serve answered ${res.status}.`;
    } catch (_) {
        return "tabhand isn't running, or is on another port. Start it in the tabhand app, or run tabhand serve in Termux.";
    }
}

function connectToServe({ port, code }) {
    const base = `http://127.0.0.1:${port}`;
    const query = `code=${encodeURIComponent(code)}`;
    const messageListeners = [];
    const disconnectListeners = [];
    let session = null;
    let closed = false;
    // Messages wait here until the stream says which session they belong to.
    const pending = [];
    // POSTs go one at a time, so the host sees messages in the order sent.
    let sending = Promise.resolve();

    const portLike = {
        /** @type {{ message: string } | null} */
        error: null,
        onMessage: { addListener: (listener) => messageListeners.push(listener) },
        onDisconnect: { addListener: (listener) => disconnectListeners.push(listener) },
        postMessage(message) {
            if (closed) throw new Error("The connection to tabhand serve is closed.");
            const body = JSON.stringify(message);
            if (session) send(body);
            else pending.push(body);
        },
        // As with a native port, closing from this side tells no listener.
        disconnect() {
            close(null, false);
        },
    };

    function send(body) {
        sending = sending.then(async () => {
            if (closed) return;
            try {
                const res = await fetch(`${base}/msg?${query}&session=${session}`, { method: "POST", body });
                if (!res.ok) close(`tabhand serve refused a message (${res.status}).`);
            } catch (e) {
                close(`Lost the connection to tabhand serve: ${e?.message ?? e}`);
            }
        });
    }

    function close(why, notify = true) {
        if (closed) return;
        closed = true;
        clearInterval(keepAwake);
        events.close();
        portLike.error = why ? { message: why } : null;
        if (notify) for (const listener of disconnectListeners) listener(portLike);
    }

    // Firefox suspends an idle event page after 30 s, which closes the stream;
    // an open native port prevents that, an EventSource does not. An extension
    // API call resets its idle timer. The status call tells tabhand serve that
    // Firefox still runs: in the background it stops, and so do these, so
    // tabhand can say so rather than wait out a request (src/host.rs).
    const keepAwake = setInterval(() => {
        browser.runtime.getPlatformInfo();
        fetch(`${base}/status?${query}`).catch(() => {});
    }, 20_000);
    const events = new EventSource(`${base}/events?${query}`);
    events.addEventListener("session", (event) => {
        session = event.data;
        for (const body of pending.splice(0)) send(body);
    });
    events.onmessage = (event) => {
        let message;
        try {
            message = JSON.parse(event.data);
        } catch (_) {
            return;
        }
        for (const listener of messageListeners) listener(message, portLike);
    };
    // EventSource would retry by itself; the reconnect alarm does that instead,
    // so the popup can say what went wrong meanwhile.
    events.onerror = async () => {
        if (closed) return;
        events.close();
        close(await diagnoseServe(base, query));
    };
    return portLike;
}
