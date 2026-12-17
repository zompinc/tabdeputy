"use strict";

// The connection to the tabdeputy native host, which the browser starts on
// `runtime.connectNative` and which relays every server's requests. Replaces
// MCPSafari's WebSocket bridge: there is no port to dial and no token, since
// only this extension can start the host (see docs/design.md).
//
// An open native port keeps a Chromium service worker alive, and the reconnect
// alarm in background-startup.js wakes a stopped one to dial again.
//
// Firefox for Android has no native messaging, and Safari's reaches only the
// app the extension ships in. There the extension reaches `tabdeputy serve` over
// HTTP instead (background-serve.js), with the pairing code the user entered;
// that connection behaves like a port here.

const HOST_NAME = "com.zomp.tabdeputy";

/**
 * A native port, or the stand-in for one that background-serve.js returns.
 * Firefox says why a native port closed in `error`.
 * @typedef {{
 *   error?: { message: string } | null,
 *   onMessage: { addListener(listener: (message: unknown) => void): unknown },
 *   onDisconnect: { addListener(listener: () => void): unknown },
 *   postMessage(message: unknown): void,
 *   disconnect(): void,
 * }} HostPort
 */
/**
 * A message from the host, as far as the background reads it.
 * @typedef {{
 *   type?: unknown,
 *   handle?: unknown,
 *   hostVersion?: unknown,
 *   servers?: unknown,
 *   server?: unknown,
 *   id?: unknown,
 *   method?: unknown,
 *   params?: unknown,
 * }} HostMessage
 */
/** @typedef {{ id: string | number, name?: string, folder?: string, client?: string }} HostServer */

/** @type {HostPort | null} */
let hostPort = null;
// A fresh id for each host process, so a server key from an earlier host can't
// match a server of this one (see `serverKey`).
/** @type {string | null} */
let hostSession = null;
/**
 * @type {{
 *   connected: boolean,
 *   handle: string | null,
 *   hostVersion: string | null,
 *   servers: HostServer[],
 *   error: string | null,
 *   userDisconnected: boolean,
 * }}
 */
const hostState = {
    connected: false,
    handle: null,
    hostVersion: null,
    servers: [],
    error: null,
    userDisconnected: false,
};

// Whether this is the Safari build: scripts/build-extension.mjs sets it, since
// Safari 17 has `runtime.connectNative` and nothing at run time told it apart.
const IS_SAFARI = false;

// How this browser reaches tabdeputy: a native host the browser starts, or,
// without native messaging to it (Firefox for Android, Safari), `tabdeputy serve`.
const HOST_TRANSPORT = /** @type {typeof browser.runtime.connectNative | undefined} */ (browser.runtime.connectNative) && !IS_SAFARI ? "native" : "serve";

function bridgeState() {
    return { ...hostState, transport: HOST_TRANSPORT };
}

/** @param {unknown} server */
function serverKey(server) {
    return `${hostSession}:${server}`;
}

// What the popup calls a connected server, from how it introduced itself, or
// null when no connected server has this key.
/** @param {string | null | undefined} key */
function connectedServerLabel(key) {
    const server = hostState.servers.find((s) => s && serverKey(s.id) === key);
    if (!server) return null;
    const leaf = String(server.folder ?? "").split(/[\\/]/).filter(Boolean).pop() ?? "";
    return server.name || leaf || `agent ${server.id}`;
}

async function profileInfo() {
    const stored = await browser.storage.local.get(["profileId", "profileName"]);
    let profileId = stored.profileId;
    if (!profileId) {
        profileId = crypto.randomUUID();
        await browser.storage.local.set({ profileId });
    }
    return { profileId, profileName: stored.profileName ?? null };
}

async function browserInfo() {
    if (IS_SAFARI) {
        const version = /Version\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? "";
        return { browser: "safari", browserVersion: version };
    }
    if (browser.runtime.getBrowserInfo) {
        const info = await browser.runtime.getBrowserInfo();
        return { browser: "firefox", browserVersion: info.version };
    }
    const brands = navigator.userAgentData?.brands ?? [];
    const known = [
        ["Microsoft Edge", "edge"],
        ["Brave", "brave"],
        ["Google Chrome", "chrome"],
        ["Chromium", "chromium"],
    ];
    for (const [brand, name] of known) {
        const match = brands.find((b) => b.brand === brand);
        if (match) return { browser: name, browserVersion: match.version };
    }
    return { browser: "chromium", browserVersion: "" };
}

async function connectToHost() {
    if (hostPort) return;
    const { userDisconnected } = await browser.storage.session.get("userDisconnected");
    hostState.userDisconnected = userDisconnected === true;
    if (hostState.userDisconnected) return;
    /** @type {HostPort} */
    let port;
    try {
        port = HOST_TRANSPORT === "native" ? browser.runtime.connectNative(HOST_NAME) : await openServePort();
    } catch (e) {
        hostState.error = hostError(/** @type {Error | undefined} */ (e)?.message ?? e);
        updateConnectionBadge();
        return;
    }
    // Another call connected while this one waited for the serve settings.
    if (hostPort) {
        port.disconnect();
        return;
    }
    hostPort = port;
    hostSession = crypto.randomUUID();
    port.onMessage.addListener((message) => onHostMessage(port, message));
    port.onDisconnect.addListener(() => {
        // Chromium reports why in lastError, Firefox in port.error.
        const why = browser.runtime.lastError?.message ?? port.error?.message;
        if (hostPort !== port) return;
        dropHostPort(hostError(why ?? "The native host closed the connection."));
    });
    const [profile, info] = await Promise.all([profileInfo(), browserInfo()]);
    port.postMessage({ type: "hello", ...info, ...profile, extensionVersion: EXTENSION_VERSION });
}

/** A connection error as the popup shows it, with what to do about it. */
/** @param {unknown} why */
function hostError(why) {
    const sentence = String(why).replace(/\.?$/, ".");
    return HOST_TRANSPORT === "native" ? `${sentence} Is tabdeputy installed? Run "tabdeputy doctor".` : sentence;
}

/** Forgets the connection, closing it if it is still open. */
/** @param {string | null} error */
function dropHostPort(error) {
    const port = hostPort;
    hostPort = null;
    if (port) port.disconnect();
    Object.assign(hostState, { connected: false, handle: null, servers: [], error });
    updateConnectionBadge();
}

/** @param {string} reason */
function disconnectFromHost(reason) {
    browser.storage.session.set({ userDisconnected: true });
    hostState.userDisconnected = true;
    dropHostPort(reason);
}

/** Drops the connection and dials again, after the connection settings change. */
async function restartHostConnection() {
    dropHostPort(null);
    await reconnectToHost();
}

async function reconnectToHost() {
    await browser.storage.session.set({ userDisconnected: false });
    hostState.userDisconnected = false;
    await connectToHost();
}

/** @param {HostPort} port @param {unknown} received */
function onHostMessage(port, received) {
    if (!received || typeof received !== "object") return;
    const message = /** @type {HostMessage} */ (received);
    switch (message.type) {
        case "hello":
            Object.assign(hostState, {
                connected: true,
                handle: message.handle,
                hostVersion: message.hostVersion,
                error: null,
            });
            updateConnectionBadge();
            break;
        case "servers":
            hostState.servers = Array.isArray(message.servers) ? message.servers : [];
            break;
        case "request":
            answerRequest(port, message);
            break;
    }
}

// One request in, one response out, in MCPSafari's response shape: `success`,
// `data` as a JSON string, or `error` with `errorCode` and `recoveryAction`.
/** @param {HostPort} port @param {HostMessage} message */
async function answerRequest(port, message) {
    const { server, id, method, params } = message;
    let response;
    try {
        await sessionRestored;
        response = await handleRequest({ id, action: /** @type {string} */ (method), params: params ?? {} }, serverKey(server));
    } catch (err) {
        response = failureResponse(id, err);
    }
    if (hostPort !== port) return;
    try {
        port.postMessage({ type: "response", server, ...response, id });
    } catch (err) {
        // Over the browser's limit for one message: tell the server rather than
        // leave it waiting out its timeout.
        port.postMessage({
            type: "response",
            server,
            ...failureResponse(id, toolError("response_too_large", `The result could not be sent: ${/** @type {Error} */ (err).message}`, "fix_input")),
            id,
        });
    }
}

function updateConnectionBadge() {
    const text = hostState.connected ? "" : "off";
    try {
        browser.action.setBadgeText({ text });
        browser.action.setBadgeBackgroundColor({ color: "#9e9e9e" });
    } catch (_) { /* not supported */ }
}
