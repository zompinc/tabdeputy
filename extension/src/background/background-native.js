"use strict";

// Trusted input on Firefox, which has no debugger API. The extension works out
// what to send and where, and answers with a plan; the server sends it as real
// operating-system input (src/native) and checks where the pointer landed with
// `native_pointer_check`. A click or key that can load a page is wrapped in the
// same load watch synthetic input uses, armed (`native_arm`) before the server
// sends anything and finished (`native_settle`) after.
//
// It takes over the user's real pointer and keyboard, so it is off until the
// user turns it on in the options page, and the tab must be the active tab of
// the focused window: real input goes to whatever is in front.

const NATIVE_SETTLE_TTL_MS = 60_000;
/** @type {Map<string, {watch: Awaited<ReturnType<typeof armSettle>>, timer: ReturnType<typeof setTimeout>}>} */
const nativeSettles = new Map();

function nativeInputOffError() {
    return toolError(
        "trusted_input_off",
        "Trusted input in Firefox uses the real mouse and keyboard, which the user hasn't allowed. They turn it on in "
            + "tabdeputy's options (\"Let agents use the real mouse and keyboard\"). Use synthetic input (omit trusted) meanwhile.",
        "ask_user",
    );
}

/** @param {number} tabId */
async function assertTabInFront(tabId) {
    const tab = await browser.tabs.get(tabId);
    const window = await browser.windows.get(tab.windowId);
    if (!tab.active || !window.focused) {
        throw toolError(
            "native_input_not_front",
            "Trusted input in Firefox sends real input, which goes to whatever is in front, and this tab is not the "
                + "active tab of the window in front. Ask the user before bringing it forward (select_tab with "
                + "activate), or omit trusted to use synthetic input.",
            "ask_user",
        );
    }
}

/** @param {ContentActionParams} params */
async function nativeReady(params) {
    if (!settings.allowNativeInput) throw nativeInputOffError();
    await ensureTabAccess(params.tabId);
    requireTopFrameTarget(params, TRUSTED_TOP_FRAME_ONLY);
    await assertTabInFront(params.tabId);
}

/** @param {{deviceX?: number, deviceY?: number, viewportX?: number, viewportY?: number} | null | undefined} point */
function nativeTarget(point) {
    if (!point || !Number.isFinite(point.deviceX) || !Number.isFinite(point.deviceY)) return null;
    return { deviceX: point.deviceX, deviceY: point.deviceY, viewportX: point.viewportX, viewportY: point.viewportY };
}

/**
 * @param {ContentActionParams} params
 * @param {string} action
 * @returns {Promise<{nativeInput: object}>}
 */
async function nativePointerPlan(params, action) {
    await nativeReady(params);
    const points = await sendToContentScript(params.tabId, {
        action: "native_pointer_points",
        params: { ...params, windowVerified: true },
    });
    const from = nativeTarget(points?.from);
    if (!from) {
        throw toolError("native_input_unsupported", "This browser doesn't say where the page is on screen. Omit trusted.", "fix_input");
    }
    const to = nativeTarget(points?.to);
    if (action === "drag" && !to) throw toolError("invalid_input", "drag needs a target: toUid or toSelector", "fix_input");
    return {
        nativeInput: {
            kind: "pointer",
            action,
            from,
            ...(to ? { to } : {}),
            clicks: params.doubleClick ? 2 : 1,
        },
    };
}

// Real keys reach Firefox itself as well as the page, so a shortcut that acts
// on the browser or the desktop would really close a tab, open a dialog that
// takes the next keys, or leave the page; CDP's keys on Chromium reach only
// the page. These are refused. Each entry is `<modifier bits>:<DOM code>`.
const C = CDP_MODIFIERS.Control;
const S = CDP_MODIFIERS.Shift;
const A = CDP_MODIFIERS.Alt;
const BROWSER_SHORTCUTS = new Set([
    // Close or quit; switch, open or reopen tabs and windows.
    ...["KeyW", "KeyQ", "F4", "Tab", "PageUp", "PageDown", "KeyN", "KeyT"].map((code) => `${C}:${code}`),
    ...["KeyW", "KeyQ", "Tab", "KeyN", "KeyP", "KeyT"].map((code) => `${C | S}:${code}`),
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${C}:Digit${n}`),
    // The address and search bars, and dialogs and panels that take the keys
    // that follow: open, save, print, bookmarks, history, downloads, source.
    ...["KeyL", "KeyK", "KeyE", "KeyO", "KeyS", "KeyP", "KeyD", "KeyB", "KeyH", "KeyJ", "KeyU"].map((code) => `${C}:${code}`),
    ...["KeyA", "KeyB", "KeyH", "KeyI", "KeyJ", "KeyK", "KeyC", "KeyE", "KeyM", "KeyO", "Delete"].map((code) => `${C | S}:${code}`),
    // Windows' own: close the window, switch apps, the window menu.
    ...["F4", "Tab", "Escape", "Space", "KeyD", "Home"].map((code) => `${A}:${code}`),
    // Help, the address bar, caret browsing, the menu bar, full screen, DevTools.
    ...["F1", "F6", "F7", "F10", "F11", "F12"].map((code) => `0:${code}`),
]);

// Real keys paste the user's own clipboard, which may hold a password or
// anything else they copied, into a page the agent can read. CDP's keys on
// Chromium dispatch the events without the paste. To put text in a field,
// type_text sends it.
const PASTE_SHORTCUTS = new Set([`${C}:KeyV`, `${C | S}:KeyV`, `${S}:Insert`]);

/** @param {string} combo @param {{code: string}} key @param {number} modifiers */
function refuseBrowserShortcut(combo, key, modifiers) {
    if (PASTE_SHORTCUTS.has(`${modifiers}:${key.code}`)) {
        throw toolError(
            "native_key_refused",
            `${combo} would paste the user's clipboard, so trusted input in Firefox doesn't send it. `
                + "Use type_text to enter text.",
            "fix_input",
        );
    }
    const meta = modifiers & CDP_MODIFIERS.Meta;
    // A function key with a modifier is the browser's or the desktop's:
    // Shift+F10 opens Firefox's context menu, whose Paste and Inspect items
    // reach the clipboard and DevTools.
    const modifiedFunctionKey = modifiers !== 0 && /^F\d+$/.test(key.code);
    // Alt with a plain letter opens Firefox's menus; a page's access keys are
    // Alt+Shift in Firefox, which stays allowed.
    const altLetter = modifiers === A && /^Key[A-Z]$/.test(key.code);
    if (meta || altLetter || modifiedFunctionKey || BROWSER_SHORTCUTS.has(`${modifiers}:${key.code}`)) {
        throw toolError(
            "native_key_refused",
            `${combo} would act on Firefox or Windows, not only the page, so trusted input in Firefox doesn't send it. `
                + "Use the tool for it (close_tab, navigate) or omit trusted.",
            "fix_input",
        );
    }
}

// A key name or combination as a step. A printable character with no Ctrl,
// Alt or Meta goes as text, which types that character whatever the user's
// keyboard layout; a virtual key would type whatever that layout puts there.
// Everything else is a virtual key with modifiers.
/** @param {string} combo */
function nativeKeyStep(combo) {
    const key = parseKeyCombo(combo);
    const printable = typeof key.text === "string" && [...key.text].length === 1 && key.text >= " ";
    if (!key.modifiers && printable) return { type: "text", text: key.text };
    const modifiers = key.modifiers | (key.shift ? CDP_MODIFIERS.Shift : 0);
    refuseBrowserShortcut(combo, key, modifiers);
    if (key.keyCode) return { type: "key", vk: key.keyCode, modifiers };
    throw toolError("invalid_input", `"${combo}" has no key that trusted input can press with modifiers. Omit trusted.`, "fix_input");
}

/** @param {ContentActionParams} params */
async function focusForKeys(params) {
    if (params.uid || params.selector) await focusTarget(params);
    else await sendToContentScript(params.tabId, { action: "prepare_native_key", params: {} });
}

/**
 * @param {ContentActionParams} params
 * @returns {Promise<{nativeInput: object}>}
 */
async function nativeTypePlan(params) {
    const text = String(params.text ?? "");
    if ([...text].length > MAX_TRUSTED_TEXT) {
        throw toolError("invalid_input", `Trusted typing sends one key per character and is for short text; ${MAX_TRUSTED_TEXT} characters at most. Omit trusted for longer text.`, "fix_input");
    }
    await nativeReady(params);
    await focusForKeys(params);
    const steps = [];
    if (params.clearFirst) steps.push(nativeKeyStep(SELECT_ALL), nativeKeyStep("Backspace"));
    if (text) steps.push({ type: "text", text });
    if (params.submitKey) steps.push(nativeKeyStep(String(params.submitKey)));
    return { nativeInput: { kind: "keys", steps } };
}

/**
 * @param {ContentActionParams} params
 * @returns {Promise<{nativeInput: object}>}
 */
async function nativePressKeyPlan(params) {
    const step = nativeKeyStep(String(params.key ?? ""));
    await nativeReady(params);
    await focusForKeys(params);
    return { nativeInput: { kind: "keys", steps: [step] } };
}

/** @type {Map<string, (params: ContentActionParams) => Promise<{nativeInput: object}>>} */
const NATIVE_PLANNERS = new Map([
    ["click", (params) => nativePointerPlan(params, "click")],
    ["hover", (params) => nativePointerPlan(params, "hover")],
    ["drag", (params) => nativePointerPlan(params, "drag")],
    ["type_text", nativeTypePlan],
    ["press_key", nativePressKeyPlan],
]);

// Arms the load watch before the server sends input; the token finishes it.
/** @param {{tabId: number}} params */
async function handleNativeArm(params) {
    const watch = await armSettle(params.tabId);
    const token = crypto.randomUUID();
    const timer = setTimeout(() => {
        nativeSettles.delete(token);
        watch.abandon();
    }, NATIVE_SETTLE_TTL_MS);
    nativeSettles.set(token, { watch, timer });
    return { token };
}

// After the server's input: waits for a load it started, and answers with
// `result` and where the page went, as a synthetic interaction does.
/** @param {{token: string, result?: unknown, failed?: boolean, action?: string}} params */
async function handleNativeSettle(params) {
    const entry = nativeSettles.get(params.token);
    if (!entry) return params.result ?? null;
    nativeSettles.delete(params.token);
    clearTimeout(entry.timer);
    if (params.failed === true) {
        entry.watch.abandon();
        return null;
    }
    return entry.watch.finish(String(params.action ?? ""), params.result ?? null);
}
