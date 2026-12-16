"use strict";

// Trusted input and screenshots through the Chrome DevTools Protocol
// (`chrome.debugger`), on Chromium only.
//
// Events sent with CDP's Input domain reach the page as `isTrusted` events, the
// same as a person's, without moving the user's pointer or needing the browser
// in front. The cost is the browser's "started debugging this browser" bar
// while the debugger is attached, so it attaches to one tab for the call that
// needs it and detaches after DETACH_AFTER_MS without use. Closing the bar
// detaches it; that tab then refuses trusted input until it navigates, so the
// user's "stop" is respected.
//
// The Chromium build asks for `debugger` at install, since Chrome refuses it as
// an optional permission; tabdeputy uses it only once the user turns on the
// switch in the options page. It is not limited by host permissions, so every command is preceded by the
// same grant check as the content-script tools, and a debugged tab that
// navigates to an ungranted site is detached at once.

const DEBUGGER_PROTOCOL_VERSION = "1.3";
const DETACH_AFTER_MS = 30_000;

/** @type {Map<number, ReturnType<typeof setTimeout> | undefined>} tabId to its idle-detach timer. */
const debuggedTabs = new Map();
/** @type {Set<number>} Tabs whose debugging bar the user closed. */
const debuggingRefusedTabs = new Set();

function trustedUnavailableError() {
    return toolError(
        "trusted_input_off",
        debuggerOffered()
            ? "The debugger is off, which trusted input, screenshots and debugger reads need. The user "
                + "turns it on in tabdeputy's options (\"Trusted input, screenshots and network details\"). "
                + "Meanwhile use synthetic input (omit trusted) or the page capture (omit debugger)."
            : "This browser has no debugger API, so trusted input, screenshots and debugger reads "
                + "aren't available. Use synthetic input (omit trusted) or the page capture (omit debugger).",
        "ask_user",
    );
}

function debuggingRefusedError() {
    return toolError(
        "trusted_input_stopped",
        "The user closed the browser's debugging bar on this tab, which stops trusted input, "
            + "screenshots and debugger reads here until the tab loads another page. Use synthetic input "
            + "or the page capture (omit debugger), or ask the user.",
        "ask_user",
    );
}

// Whether this build has the debugger, whatever the switch says.
function debuggerOffered() {
    return (browser.runtime.getManifest().permissions ?? []).includes("debugger");
}

async function debuggerPermitted() {
    return browser.debugger !== undefined && settings.allowTrustedInput;
}

/** @param {number} tabId */
function scheduleDetach(tabId) {
    clearTimeout(debuggedTabs.get(tabId));
    // A tab being recorded (background-capture.js) is held for longer.
    const idle = captures.has(tabId) ? CAPTURE_HOLD_MS : DETACH_AFTER_MS;
    debuggedTabs.set(tabId, setTimeout(() => detachDebugger(tabId), idle));
}

/** @param {number} tabId */
async function detachDebugger(tabId) {
    clearTimeout(debuggedTabs.get(tabId));
    stopCapture(tabId);
    if (!debuggedTabs.delete(tabId)) return;
    try {
        await browser.debugger.detach({ tabId });
    } catch (_) { /* already gone */ }
}

// Runs `work` with a function that sends CDP commands to the tab. The grant is
// checked first, every time, since the debugger itself would let us act on
// any page.
/**
 * @typedef {(method: string, params?: object) => Promise<{ [key: string]: unknown } | undefined>} CdpSend
 */
/**
 * @template T
 * @param {number} tabId
 * @param {(send: CdpSend) => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withDebugger(tabId, work) {
    if (!(await debuggerPermitted())) throw trustedUnavailableError();
    if (debuggingRefusedTabs.has(tabId)) throw debuggingRefusedError();
    await ensureTabAccess(tabId);
    if (!debuggedTabs.has(tabId)) {
        try {
            await browser.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
        } catch (err) {
            const message = String(/** @type {Error | null | undefined} */ (err)?.message ?? err);
            if (/already attached/i.test(message)) {
                throw toolError(
                    "debugger_busy",
                    "Another debugger, such as the browser's developer tools, is attached to this tab. "
                        + "Ask the user to close it, or use synthetic input.",
                    "ask_user",
                );
            }
            throw err;
        }
        debuggedTabs.set(tabId, undefined);
    }
    scheduleDetach(tabId);
    /** @type {CdpSend} */
    const send = (method, params = {}) => browser.debugger.sendCommand({ tabId }, method, params);
    return work(send);
}

if (browser.debugger) {
    browser.debugger.onDetach.addListener((source, reason) => {
        if (source.tabId === undefined) return;
        clearTimeout(debuggedTabs.get(source.tabId));
        debuggedTabs.delete(source.tabId);
        stopCapture(source.tabId);
        if (reason === "canceled_by_user") debuggingRefusedTabs.add(source.tabId);
    });
}

// Turning the switch off detaches every tab now, not after the idle timeout.
browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || changes.allowTrustedInput?.newValue !== false) return;
    for (const tabId of [...debuggedTabs.keys()]) detachDebugger(tabId);
});

browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (!changeInfo.url) return;
    debuggingRefusedTabs.delete(tabId);
    if (debuggedTabs.has(tabId) && !originGranted(originOfUrl(changeInfo.url))) detachDebugger(tabId);
});
browser.tabs.onRemoved.addListener((tabId) => {
    clearTimeout(debuggedTabs.get(tabId));
    debuggedTabs.delete(tabId);
    stopCapture(tabId);
    debuggingRefusedTabs.delete(tabId);
});

// --- Keys ------------------------------------------------------------------

// CDP's modifier bits.
const CDP_MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
/** @type {Record<string, keyof typeof CDP_MODIFIERS>} */
const MODIFIER_ALIASES = {
    alt: "Alt", option: "Alt",
    control: "Control", ctrl: "Control",
    meta: "Meta", cmd: "Meta", command: "Meta", super: "Meta", win: "Meta",
    shift: "Shift",
};

// Named keys: DOM `key` to [DOM `code`, Windows virtual key code, text].
/** @type {Record<string, [string, number, string]>} */
const NAMED_KEYS = {
    Enter: ["Enter", 13, "\r"], Tab: ["Tab", 9, ""], Escape: ["Escape", 27, ""],
    Backspace: ["Backspace", 8, ""], Delete: ["Delete", 46, ""], Insert: ["Insert", 45, ""],
    ArrowUp: ["ArrowUp", 38, ""], ArrowDown: ["ArrowDown", 40, ""],
    ArrowLeft: ["ArrowLeft", 37, ""], ArrowRight: ["ArrowRight", 39, ""],
    Home: ["Home", 36, ""], End: ["End", 35, ""], PageUp: ["PageUp", 33, ""], PageDown: ["PageDown", 34, ""],
    " ": ["Space", 32, " "], Space: ["Space", 32, " "],
};
for (let n = 1; n <= 12; n += 1) NAMED_KEYS[`F${n}`] = [`F${n}`, 111 + n, ""];
/** @type {Record<string, string>} */
const KEY_ALIASES = { esc: "Escape", return: "Enter", del: "Delete", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", space: " " };

const SHIFTED_PUNCTUATION = '~!@#$%^&*()_+{}|:"<>?';

// What one character or key name is as a CDP key event, without modifiers.
/**
 * @typedef {{ key: string, code: string, keyCode: number, text: string, shift?: boolean }} KeyDescription
 */
/**
 * @param {string} name
 * @returns {KeyDescription | null}
 */
function keyDescription(name) {
    const alias = KEY_ALIASES[name.toLowerCase()];
    const key = alias ?? (NAMED_KEYS[name] ? name : null);
    if (key) {
        const [code, keyCode, text] = NAMED_KEYS[key];
        return { key: key === "Space" ? " " : key, code, keyCode, text };
    }
    if ([...name].length !== 1) return null;
    const ch = name;
    if (/^[a-z]$/i.test(ch)) {
        const upper = ch.toUpperCase();
        return { key: ch, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: ch, shift: ch !== ch.toLowerCase() };
    }
    if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), text: ch };
    // Anything else is typed as text, which is what a page sees from a
    // keyboard layout it doesn't know.
    return { key: ch, code: "", keyCode: 0, text: ch, shift: SHIFTED_PUNCTUATION.includes(ch) };
}

// "Control+Shift+a" -> modifiers and the key. A lone "+" and a combination
// ending in "++" mean the plus key, as upstream's press_key reads them.
/**
 * @param {string} combo
 * @returns {KeyDescription & { modifiers: number }}
 */
function parseKeyCombo(combo) {
    const parts = combo === "+" ? ["+"] : combo.endsWith("++") ? [...combo.slice(0, -2).split("+"), "+"] : combo.split("+");
    const keyName = parts.pop();
    let modifiers = 0;
    for (const part of parts) {
        const modifier = MODIFIER_ALIASES[part.toLowerCase()];
        if (!modifier) throw toolError("invalid_input", `Unknown modifier "${part}" in "${combo}"`, "fix_input");
        modifiers |= CDP_MODIFIERS[modifier];
    }
    const described = keyDescription(keyName ?? "");
    if (!described) throw toolError("invalid_input", `Unknown key "${keyName}" in "${combo}"`, "fix_input");
    return { modifiers, ...described };
}

/**
 * @param {CdpSend} send
 * @param {KeyDescription & { modifiers?: number }} key
 */
async function sendKey(send, { key, code, keyCode, text, modifiers = 0, shift = false }) {
    const mods = modifiers | (shift ? CDP_MODIFIERS.Shift : 0);
    // A shortcut produces no text, as on a real keyboard.
    const produces = mods & (CDP_MODIFIERS.Control | CDP_MODIFIERS.Meta | CDP_MODIFIERS.Alt) ? "" : text;
    const common = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers: mods };
    await send("Input.dispatchKeyEvent", { type: produces ? "keyDown" : "rawKeyDown", ...common, text: produces, unmodifiedText: produces });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...common });
}

// --- Pointer ---------------------------------------------------------------

/**
 * @param {ContentActionParams} params
 * @returns {Promise<{ from: Point, to: Point | null }>}
 */
async function pointerPoints(params) {
    requireTopFrameTarget(params, TRUSTED_TOP_FRAME_ONLY);
    // `windowVerified` skips the content script's "is the page focused" check,
    // which matters for OS input and not for CDP, which reaches the page as is.
    const points = await sendToContentScript(params.tabId, {
        action: "native_pointer_points",
        params: { ...params, windowVerified: true },
    });
    /** @param {{ viewportX: number, viewportY: number }} p */
    const at = (p) => ({ x: p.viewportX, y: p.viewportY });
    return { from: at(points.from), to: points.to ? at(points.to) : null };
}

const TRUSTED_TOP_FRAME_ONLY =
    "Trusted input reaches the top frame only, and this element is inside an iframe. "
    + "Omit trusted to use synthetic input, which works in every frame.";

/** @typedef {{ x: number, y: number }} Point */
/**
 * @param {CdpSend} send
 * @param {string} type
 * @param {Point} point
 * @param {object} [extra]
 */
function mouse(send, type, point, extra = {}) {
    return send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, ...extra });
}

/** @param {ContentActionParams} params */
async function trustedClick(params) {
    const { from } = await pointerPoints(params);
    return withDebugger(params.tabId, async (send) => {
        await mouse(send, "mouseMoved", from);
        const clicks = params.doubleClick ? 2 : 1;
        for (let count = 1; count <= clicks; count += 1) {
            await mouse(send, "mousePressed", from, { button: "left", buttons: 1, clickCount: count });
            await mouse(send, "mouseReleased", from, { button: "left", buttons: 0, clickCount: count });
        }
        return `Trusted ${clicks === 2 ? "double-click" : "click"} at (${Math.round(from.x)}, ${Math.round(from.y)})`;
    });
}

/** @param {ContentActionParams} params */
async function trustedHover(params) {
    const { from } = await pointerPoints(params);
    return withDebugger(params.tabId, async (send) => {
        await mouse(send, "mouseMoved", from);
        return `Trusted hover at (${Math.round(from.x)}, ${Math.round(from.y)})`;
    });
}

const DRAG_STEPS = 10;

/** @param {ContentActionParams} params */
async function trustedDrag(params) {
    const { from, to } = await pointerPoints(params);
    if (!to) throw toolError("invalid_input", "drag needs a target: toUid or toSelector", "fix_input");
    return withDebugger(params.tabId, async (send) => {
        await mouse(send, "mouseMoved", from);
        await mouse(send, "mousePressed", from, { button: "left", buttons: 1, clickCount: 1 });
        try {
            for (let step = 1; step <= DRAG_STEPS; step += 1) {
                const t = step / DRAG_STEPS;
                await mouse(send, "mouseMoved", { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }, { button: "left", buttons: 1 });
                await delay(16);
            }
        } finally {
            await mouse(send, "mouseReleased", to, { button: "left", buttons: 0, clickCount: 1 });
        }
        return `Trusted drag from (${Math.round(from.x)}, ${Math.round(from.y)}) to (${Math.round(to.x)}, ${Math.round(to.y)})`;
    });
}

// --- Keyboard --------------------------------------------------------------

const MAX_TRUSTED_TEXT = 1000;
const SELECT_ALL = /Mac/i.test(navigator.platform ?? "") ? "Meta+a" : "Control+a";

/** @param {ContentActionParams} params */
async function focusTarget(params) {
    if (!params.uid && !params.selector) return;
    await sendToContentScript(params.tabId, { action: "prepare_native_input", params: { uid: params.uid, selector: params.selector } });
}

/** @param {ContentActionParams} params */
async function trustedTypeText(params) {
    const text = String(params.text ?? "");
    if ([...text].length > MAX_TRUSTED_TEXT) {
        throw toolError("invalid_input", `Trusted typing sends one key per character and is for short text; ${MAX_TRUSTED_TEXT} characters at most. Omit trusted for longer text.`, "fix_input");
    }
    await focusTarget(params);
    return withDebugger(params.tabId, async (send) => {
        if (params.clearFirst) {
            await sendKey(send, parseKeyCombo(SELECT_ALL));
            await sendKey(send, parseKeyCombo("Backspace"));
        }
        for (const ch of text) {
            if (ch === "\n") await sendKey(send, parseKeyCombo("Enter"));
            else if (ch === "\t") await sendKey(send, parseKeyCombo("Tab"));
            // One character always has a description.
            else await sendKey(send, /** @type {KeyDescription} */ (keyDescription(ch)));
        }
        if (params.submitKey) await sendKey(send, parseKeyCombo(String(params.submitKey)));
        return `Trusted typing: ${[...text].length} character(s)${params.submitKey ? `, then ${params.submitKey}` : ""}`;
    });
}

/** @param {ContentActionParams} params */
async function trustedPressKey(params) {
    const combo = parseKeyCombo(String(params.key ?? ""));
    await focusTarget(params);
    return withDebugger(params.tabId, async (send) => {
        await sendKey(send, combo);
        return `Trusted key press: ${params.key}`;
    });
}

const TRUSTED_HANDLERS = new Map([
    ["click", trustedClick],
    ["hover", trustedHover],
    ["drag", trustedDrag],
    ["type_text", trustedTypeText],
    ["press_key", trustedPressKey],
]);

// --- Screenshots -------------------------------------------------------------

// The viewport of a tab that is showing, as base64 PNG. `handleScreenshot`
// brings the tab forward first and crops and scales the result.
// A page the browser isn't drawing (its window minimized, or the screen off
// or locked) never answers a capture. Each one left waiting stays queued in
// the page, and a capture every second for minutes (ask_human's phone page)
// left the tab unable to answer anything at all, so a capture that runs out
// is dropped by detaching.
const CAPTURE_DEADLINE_MS = 10_000;

/** @param {number} tabId */
async function captureWithDebugger(tabId) {
    return withDebugger(tabId, async (send) => {
        try {
            const shot = await withDeadline(send("Page.captureScreenshot", { format: "png" }), CAPTURE_DEADLINE_MS);
            return /** @type {{ data: string }} */ (shot).data;
        } catch (err) {
            if (!(err instanceof DeadlineExceeded)) throw err;
            await detachDebugger(tabId);
            throw notDrawnError();
        }
    });
}

function notDrawnError() {
    return toolError(
        "page_not_drawn",
        "The browser isn't drawing this tab, so there is nothing to capture: its window may be minimized, "
            + "or the screen off or locked. Ask the user to show it.",
        "ask_user",
    );
}
