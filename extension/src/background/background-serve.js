"use strict";

// The connection to `tabdeputy serve`, for a browser without native messaging,
// which means Firefox for Android and Safari (see src/serve.rs). tabdeputy runs
// on the same device (in Termux on Android) and listens on 127.0.0.1.
// Messages from it arrive on a server-sent event stream and messages to it go
// out as POSTs, since Firefox for Android upgrades a WebSocket to localhost to
// TLS.
//
// Any app on the device can listen on the port while tabdeputy isn't running, so
// the code `tabdeputy serve` printed, which the user entered in the options
// page, is never sent. Instead each side proves it knows it:
//
// 1. The extension sends a random nonce to `/hello`. tabdeputy answers with a
//    challenge and an HMAC of both, keyed with the code; nothing goes further
//    unless that checks out.
// 1. The extension opens `/events` with its own HMAC over the challenge,
//    which tabdeputy accepts once.
// 1. The stream's first event names the session, with tabdeputy's HMAC over it,
//    in case another app took the port between the two connections.
//
// After that, messages carry the session id, which only the stream reveals.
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

/**
 * Saves new settings from the options page and dials with them.
 * @param {{ port?: unknown, code?: unknown }} settings
 */
async function setServeSettings({ port, code }) {
    await browser.storage.local.set({ servePort: Number(port), serveCode: String(code ?? "").trim() });
    await restartHostConnection();
}

/** Dials `tabdeputy serve` with the saved settings, or throws why it can't. */
async function openServePort() {
    const settings = await serveSettings();
    if (!settings.code) {
        throw new Error("This browser reaches tabdeputy through the tabdeputy app or `tabdeputy serve`. Enter the pairing code it shows in tabdeputy's options.");
    }
    return connectToServe(settings);
}

/**
 * The code as both sides key their proofs: as `normalize` in src/serve.rs.
 * @param {string} code
 */
function normalizeServeCode(code) {
    return String(code)
        .replace(/[-\s_]/g, "")
        .toUpperCase()
        .replace(/O/g, "0")
        .replace(/[IL]/g, "1");
}

/** @param {ArrayBuffer | Uint8Array} bytes */
function bytesToHex(bytes) {
    return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** @param {unknown} hex */
function hexToBytes(hex) {
    if (typeof hex !== "string" || !/^([0-9a-f]{2})*$/i.test(hex)) return new Uint8Array(0);
    return Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

/**
 * Signs and checks proofs of the pairing code: HMAC-SHA256 over
 * `label|port|part|part`. The port is in each, so an app on another port can't
 * pass proofs between the extension and tabdeputy and sit in the middle.
 * @param {string} code
 * @param {number} port
 */
async function serveProofs(code, port) {
    const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(normalizeServeCode(code)),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign", "verify"],
    );
    /** @param {string} label @param {string[]} parts */
    const message = (label, parts) => new TextEncoder().encode([label, String(port), ...parts].join("|"));
    return {
        /** @param {string} label @param {...string} parts */
        sign: async (label, ...parts) => bytesToHex(await crypto.subtle.sign("HMAC", key, message(label, parts))),
        // `verify` compares in constant time.
        /** @param {unknown} proof @param {string} label @param {...string} parts */
        verify: (proof, label, ...parts) => crypto.subtle.verify("HMAC", key, hexToBytes(proof), message(label, parts)),
    };
}

const SERVE_IMPOSTOR = "The app on this port doesn't know the pairing code. Enter the code the tabdeputy app or `tabdeputy serve` shows. If it is right, another app is holding the port: stop it, or choose another port in both.";

/** @param {{ port: number, code: string }} settings */
function connectToServe({ port, code }) {
    const base = `http://127.0.0.1:${port}`;
    /** @type {Array<(message: unknown, port: HostPort) => void>} */
    const messageListeners = [];
    /** @type {Array<(port: HostPort) => void>} */
    const disconnectListeners = [];
    /** @type {string | null} */
    let session = null;
    let closed = false;
    /** @type {EventSource | null} */
    let events = null;
    // Messages wait here until the session is proven.
    /** @type {string[]} */
    const pending = [];
    // POSTs go one at a time, so the host sees messages in the order sent.
    let sending = Promise.resolve();

    /** @type {HostPort} */
    const portLike = {
        /** @type {{ message: string } | null} */
        error: null,
        onMessage: { addListener: (listener) => messageListeners.push(listener) },
        onDisconnect: { addListener: (listener) => disconnectListeners.push(listener) },
        /** @param {unknown} message */
        postMessage(message) {
            if (closed) throw new Error("The connection to tabdeputy serve is closed.");
            const body = JSON.stringify(message);
            if (session) send(body);
            else pending.push(body);
        },
        // As with a native port, closing from this side tells no listener.
        disconnect() {
            close(null, false);
        },
    };

    /** @param {string} body */
    function send(body) {
        sending = sending.then(async () => {
            if (closed) return;
            try {
                const res = await fetch(`${base}/msg?session=${session}`, { method: "POST", body });
                if (!res.ok) close(`tabdeputy serve refused a message (${res.status}).`);
            } catch (e) {
                close(`Lost the connection to tabdeputy serve: ${/** @type {Error | undefined} */ (e)?.message ?? e}`);
            }
        });
    }

    /** @param {string | null} why @param {boolean} [notify] */
    function close(why, notify = true) {
        if (closed) return;
        closed = true;
        clearInterval(keepAwake);
        events?.close();
        portLike.error = why ? { message: why } : null;
        if (notify) for (const listener of disconnectListeners) listener(portLike);
    }

    // Firefox suspends an idle event page after 30 s, which closes the stream;
    // an open native port prevents that, an EventSource does not. An extension
    // API call resets its idle timer. The status call tells tabdeputy serve that
    // Firefox still runs: in the background it stops, and so do these, so
    // tabdeputy can say so rather than wait out a request (src/host.rs).
    const keepAwake = setInterval(() => {
        browser.runtime.getPlatformInfo();
        if (session) fetch(`${base}/status?session=${session}`).catch(() => {});
    }, 20_000);

    async function open() {
        const proofs = await serveProofs(code, port);
        const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
        let hello;
        try {
            const res = await fetch(`${base}/hello?nonce=${nonce}`);
            // An older tabdeputy has no /hello, and asks for the code before routing.
            if (res.status === 404 || res.status === 401 || res.status === 426) {
                return close("tabdeputy is older than this add-on. Update the tabdeputy app, or tabdeputy itself.");
            }
            if (!res.ok) return close(`tabdeputy serve answered ${res.status}.`);
            hello = await res.json();
        } catch (_) {
            return close("tabdeputy isn't running, or is on another port. Start it in the tabdeputy app, or run tabdeputy serve.");
        }
        const challenge = String(hello?.challenge ?? "");
        if (!/^[0-9a-f]{112}$/.test(challenge) || !(await proofs.verify(hello.proof, "tabdeputy serve", nonce, challenge))) {
            return close(SERVE_IMPOSTOR);
        }
        if (closed) return;
        const proof = await proofs.sign("tabdeputy add-on", challenge, nonce);
        const stream = new EventSource(`${base}/events?nonce=${nonce}&challenge=${challenge}&proof=${proof}`);
        events = stream;
        stream.addEventListener("session", async (event) => {
            let named;
            try {
                named = JSON.parse(event.data);
            } catch (_) {
                named = null;
            }
            const id = String(named?.id ?? "");
            if (!/^[0-9a-f]{32}$/.test(id) || !(await proofs.verify(named.proof, "tabdeputy session", challenge, id))) {
                return close(SERVE_IMPOSTOR);
            }
            if (closed) return;
            session = id;
            for (const body of pending.splice(0)) send(body);
        });
        stream.onmessage = (event) => {
            // Nothing is taken from the stream before its session is proven.
            if (!session) return;
            let message;
            try {
                message = JSON.parse(event.data);
            } catch (_) {
                return;
            }
            for (const listener of messageListeners) listener(message, portLike);
        };
        // EventSource would retry by itself; the reconnect alarm does that
        // instead, so the popup can say what went wrong meanwhile.
        stream.onerror = () => {
            close(session
                ? "tabdeputy serve closed the connection."
                : "tabdeputy serve refused the connection. Try again; if it keeps happening, restart the tabdeputy app.");
        };
    }
    open().catch((e) => close(`Couldn't reach tabdeputy serve: ${e?.message ?? e}`));
    return portLike;
}
