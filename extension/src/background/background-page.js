"use strict";

// Screenshots and window resizing. javascript_tool is in
// background-javascript-eval.js and background-javascript-userscripts.js.

// --- Screenshot Handler ---------------------------------------------

/**
 * @typedef {ContentActionParams & {restoreWindow?: boolean, padding?: number, scale?: number}} ScreenshotParams
 */

/** @param {ScreenshotParams} params */
async function handleScreenshot(params) {
    requireTopFrameTarget(params, SCREENSHOT_TOP_FRAME_ONLY);
    const tabId = params.tabId;
    // Before the `tabs.get` below, which blocks on Safari's dialog just like the
    // capture does. Deadlining only the capture left this line to absorb the
    // whole wait, so a blocked screenshot still took the full bridge timeout and
    // still reported the wrong reason.
    const checkedOrigin = await ensureTabAccess(tabId);
    const tab = await browser.tabs.get(tabId);
    // A minimized window isn't drawn, so its capture would wait for nothing.
    // ask_human's page (src/tools/handoff.rs) restores it: the user is away.
    // Firefox for Android has no windows API, and no minimized windows.
    if (browser.windows && (await browser.windows.get(tab.windowId)).state === "minimized") {
        if (!params.restoreWindow) throw notDrawnError();
        await browser.windows.update(tab.windowId, { state: "normal" });
    }

    // Chromium's captureVisibleTab needs every site granted, not just this
    // one; with the debugger on, CDP captures the tab instead. CDP could also
    // capture a tab in the background, but in Edge 158 that hangs after a few
    // captures and leaves the hidden page shrunk, so the tab is still brought
    // forward either way.
    const viaDebugger = await debuggerPermitted();
    if (!viaDebugger && !allSitesGranted && debuggerOffered()) {
        throw trustedUnavailableError();
    }

    // captureVisibleTab captures the active tab in a window, so a tab in the
    // background is brought forward for the capture, and the tab that was
    // showing is put back afterwards rather than left hidden behind it.
    let previouslyShowing = null;
    if (!tab.active) {
        previouslyShowing = await tabShowingIn(tab.windowId);
        await browser.tabs.update(tabId, { active: true });
        await delay(300);
    }
    try {
        return await captureShowingTab(params, tabId, tab, viaDebugger, checkedOrigin);
    } finally {
        if (previouslyShowing !== null) await giveFrontTabBack(tab.windowId, tabId, previouslyShowing);
    }
}

// The tab a window is showing, or null when Safari doesn't say in time.
/** @param {number} windowId */
async function tabShowingIn(windowId) {
    try {
        const showing = await withDeadline(browser.tabs.query({ active: true, windowId }), TAB_LISTING_TIMEOUT_MS);
        return windowShowingTab(showing)?.id ?? null;
    } catch {
        return null;
    }
}

// Only while the screenshot's tab is still the one showing: if the user or
// another agent switched tabs since, their choice stands. Best effort, since
// the capture is already done.
/** @param {number} windowId @param {number} tabId @param {number} previousTabId */
async function giveFrontTabBack(windowId, tabId, previousTabId) {
    try {
        if (await tabShowingIn(windowId) !== tabId) return;
        await withDeadline(browser.tabs.update(previousTabId, { active: true }), TAB_LISTING_TIMEOUT_MS);
    } catch {
        // The tab that was showing may have closed meanwhile.
    }
}

/**
 * @param {ScreenshotParams} params
 * @param {number} tabId
 * @param {chrome.tabs.Tab} tab
 * @param {boolean} viaDebugger
 * @param {string | null} checkedOrigin
 */
async function captureShowingTab(params, tabId, tab, viaDebugger, checkedOrigin) {
    // Context before the frame: a page that loses focus between the two reads
    // then produces a warning about a good frame rather than an all-clear on a
    // stale one.
    // The target is scrolled into view before the context read so the
    // reported viewport matches the frame.
    const target = params.uid || params.selector
        ? await sendToContentScript(tabId, {
            action: "element_rect",
            params: { uid: params.uid, selector: params.selector },
        })
        : null;
    const context = await capturePageContext(tabId);
    // Deliberately not `ensureTabAccess`: the context read above is allowed to
    // fail and still produce a picture, and a probe would turn that graceful
    // degradation into a refusal. A capture is sub-second when it is permitted
    // at all, so a deadline here separates "blocked on the dialog" from "slow".
    // captureVisibleTab takes the window, not the tab, and returns whichever
    // tab is showing. The activation in `handleScreenshot` is a request that the user's next
    // click can undo, so it is confirmed on both sides of the capture: before,
    // so a stale tab is not captured, and after, so a switch during the capture
    // does not return another page's pixels under this tab's metadata.
    await assertTabShowing(tabId, tab.windowId, "the screenshot");
    const image = viaDebugger
        ? await captureWithDebugger(tabId)
        : (await withPermissionDeadline(
            browser.tabs.captureVisibleTab(tab.windowId, { format: "png" }),
            tabId
        )).replace(/^data:image\/\w+;base64,/, "");
    await assertTabShowing(tabId, tab.windowId, "the screenshot");
    // The grant was checked for the site the tab was on then, and the page
    // can navigate before the capture: a picture of another site is dropped.
    if (checkedOrigin && originOfUrl((await browser.tabs.get(tabId)).url) !== checkedOrigin) {
        throw pageChangedError();
    }

    // The capture is the whole viewport in device pixels; an element is cut
    // out of it here, with its padding.
    const dpr = context.devicePixelRatio || 1;
    const padding = screenshotPadding(params);
    const crop = target
        ? {
            x: (target.x - padding) * dpr,
            y: (target.y - padding) * dpr,
            width: (target.width + 2 * padding) * dpr,
            height: (target.height + 2 * padding) * dpr,
        }
        : null;
    return {
        image: await cropAndScalePng(image, crop, screenshotScale(params)),
        via: viaDebugger ? "debugger" : "captureVisibleTab",
        url: tab.url,
        ...context,
        ...(target ? { target } : {}),
    };
}

const MAX_SCREENSHOT_PADDING = 200;

/** @param {ScreenshotParams} params */
function screenshotPadding(params) {
    return Math.min(Math.max(Number(params.padding ?? 16), 0), MAX_SCREENSHOT_PADDING);
}

/** @param {ScreenshotParams} params */
function screenshotScale(params) {
    return Math.min(Math.max(Number(params.scale ?? 1), 0.1), 1);
}

// Cuts `crop` (device pixels, clamped to the image) out of a base64 PNG and
// shrinks it by `scale`, in the service worker with OffscreenCanvas. Done
// here rather than with CDP's clip.scale, which on a background tab hangs
// and leaves the tab's hidden view shrunk until it is shown (Edge 158).
/**
 * @param {string} base64
 * @param {{x: number, y: number, width: number, height: number} | null} crop
 * @param {number} scale
 */
async function cropAndScalePng(base64, crop, scale) {
    if (!crop && scale === 1) return base64;
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    // Clamped on each side separately: a crop that starts before the capture
    // loses that part, rather than keeping its width and shifting over.
    const left = Math.floor(crop?.x ?? 0);
    const top = Math.floor(crop?.y ?? 0);
    const x = Math.max(0, left);
    const y = Math.max(0, top);
    const width = Math.min(bitmap.width, left + Math.ceil(crop?.width ?? bitmap.width)) - x;
    const height = Math.min(bitmap.height, top + Math.ceil(crop?.height ?? bitmap.height)) - y;
    if (width <= 0 || height <= 0) {
        throw toolError("target_not_visible", "The element is outside the captured viewport", "take_snapshot");
    }
    const out = new OffscreenCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
    /** @type {OffscreenCanvasRenderingContext2D} */ (out.getContext("2d")).drawImage(bitmap, x, y, width, height, 0, 0, out.width, out.height);
    bitmap.close();
    const png = new Uint8Array(await (await out.convertToBlob({ type: "image/png" })).arrayBuffer());
    let binary = "";
    for (let i = 0; i < png.length; i += 0x8000) binary += String.fromCharCode(...png.subarray(i, i + 0x8000));
    return btoa(binary);
}

// Viewport, scale, visibility, and focus at capture time. Safari does not
// repaint an occluded page, so a capture of a hidden page can predate the last
// action, and it does not match :focus while its window is not key.
/**
 * @param {number} tabId
 * @returns {Promise<{devicePixelRatio?: number, [key: string]: any}>}
 */
async function capturePageContext(tabId) {
    try {
        const results = await browser.scripting.executeScript({
            target: { tabId },
            func: () => ({
                visible: document.visibilityState === "visible",
                hasFocus: document.hasFocus(),
                viewport: {
                    width: window.innerWidth,
                    height: window.innerHeight,
                    // Without the scrollbar, and the page's scroll position
                    // and height, for ask_human's page to scroll as the tab.
                    clientWidth: document.documentElement.clientWidth,
                    scrollY: Math.round(window.scrollY),
                    scrollHeight: (document.scrollingElement || document.documentElement).scrollHeight,
                },
                devicePixelRatio: window.devicePixelRatio,
            }),
        });
        return results[0]?.result || {};
    } catch (err) {
        console.warn("[tabdeputy] Screenshot context unavailable:", err);
        return {};
    }
}

// The text field with the cursor, for `ask_human`'s phone page to mirror in a
// text box of its own (src/tools/handoff.rs), so the user edits it with the
// phone's keyboard. Every frame is asked, since a CAPTCHA's field is often in
// one. Only that page sees the value, never an agent.
/** @param {{tabId: number}} params */
async function handleFocusedField(params) {
    const tabId = params.tabId;
    await ensureTabAccess(tabId);
    /** @type {chrome.scripting.InjectionResult<ReturnType<typeof readFocusedField>>[]} */
    let results = [];
    try {
        results = await browser.scripting.executeScript({
            target: { tabId, allFrames: true },
            func: readFocusedField,
        });
    } catch (err) {
        console.warn("[tabdeputy] Focused field unavailable:", err);
    }
    // Not a frame from a site the user hasn't allowed.
    const allowed = [];
    for (const r of results) {
        try {
            await checkFrameAllowed(tabId, r.frameId ?? 0);
            allowed.push(r.result);
        } catch {
            // Left out, as the snapshot leaves it out.
        }
    }
    return { field: pickFocusedField(allowed) };
}

// The top frame's field if it has one; else the one in the frame that has
// focus, or the only one.
/** @param {Array<any>} answers */
function pickFocusedField(answers) {
    const found = answers.filter((a) => a && a.field);
    const top = found.find((a) => a.top);
    const focused = found.filter((a) => a.focused);
    const chosen = top || (focused.length === 1 ? focused[0] : found.length === 1 ? found[0] : null);
    return chosen ? chosen.field : null;
}

// Runs in each frame, so it uses nothing from this script. A secret's value
// (a password, a card number, a one-time code) is never read: the hand-off's
// link goes to the agent, which passes it on, so whatever the page can fetch
// the agent can too. The page overwrites such a field instead of editing it.
// The rule is a copy of content-snapshot.js's, and
// tests/sensitive-field-rule.test.mjs fails if they drift apart.
function readFocusedField() {
    // BEGIN sensitive-field-rule
    const SENSITIVE_AUTOCOMPLETE = new Set([
        "current-password",
        "new-password",
        "one-time-code",
        "cc-number",
        "cc-csc",
        "cc-exp",
        "cc-exp-month",
        "cc-exp-year",
    ]);
    // A name or label is only a hint, so short words must match whole (`pin`
    // is a secret, `shipping` is not) and long ones may sit inside a longer
    // run (`newpassword`, `confirmPassword`).
    const SECRET_HINT_WORDS = new Set([
        "pass", "pwd", "pin", "otp", "cvv", "cvc", "cvn", "cvv2", "cvc2", "ssn", "secret", "token", "2fa",
        "iban", "cardno", "ccnum", "csrf", "xsrf",
    ]);
    // Matched inside the words run together, so `api_key`, `apiKey` and
    // `x-api-key` all read as `apikey`.
    const SECRET_HINT_FRAGMENTS = [
        "password", "passwd", "passcode", "passphrase", "pincode", "secret", "token", "onetime",
        "cardnum", "creditcard", "debitcard", "apikey", "privatekey", "accesskey", "socialsecurity", "routingnumber",
    ];
    // A hint is read from its start only. A label or placeholder can be as long
    // as the page likes, and what names a field is not found deep inside one.
    const MAX_HINT_CHARS = 256;
    // Types that carry a label or a fixed value rather than something typed.
    const NON_SECRET_TYPES = new Set(["button", "submit", "reset", "image", "checkbox", "radio", "file", "range", "color"]);

    /** @param {unknown} hint */
    function hintLooksSecret(hint) {
        const words = String(hint).slice(0, MAX_HINT_CHARS)
            .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
            .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter(Boolean);
        const joined = words.join("");
        return words.some((word) => SECRET_HINT_WORDS.has(word))
            || SECRET_HINT_FRAGMENTS.some((fragment) => joined.includes(fragment));
    }

    /** @param {{ tag: string, type: unknown, autocomplete: unknown, hints: unknown[] }} field */
    function isSensitiveField({ tag, type, autocomplete, hints }) {
        if (tag !== "input" && tag !== "textarea") return false;
        const kind = String(type || "").toLowerCase();
        if (kind === "password") return true;
        if (String(autocomplete || "").toLowerCase().split(/\s+/).some((token) => SENSITIVE_AUTOCOMPLETE.has(token))) {
            return true;
        }
        if (tag === "input" && NON_SECRET_TYPES.has(kind)) return false;
        return hints.some((hint) => hint && hintLooksSecret(hint));
    }
    // END sensitive-field-rule

    // Any element: the checks below read input, textarea and editable fields.
    let active = /** @type {any} */ (document.activeElement);
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
        active = active.shadowRoot.activeElement;
    }
    const tag = active ? active.tagName : "";
    const textInput = tag === "INPUT"
        && /^(text|search|email|url|tel|password|number)$/.test(active.type);
    const writable = active && !active.readOnly && !active.disabled;
    const attr = (/** @type {string} */ name) => (active.getAttribute ? active.getAttribute(name) : null);
    const secret = (textInput || tag === "TEXTAREA") && isSensitiveField({
        tag: tag.toLowerCase(),
        type: active.type,
        autocomplete: attr("autocomplete"),
        hints: [attr("name"), active.id, attr("aria-label"), attr("inputmode"), attr("autocomplete"), active.placeholder],
    });
    const field = !writable
        ? null
        : textInput || tag === "TEXTAREA"
            ? {
                value: secret ? "" : active.value,
                ...(secret ? { withheld: true } : {}),
                kind: active.type === "password" ? "password" : "text",
                multiline: tag === "TEXTAREA",
                placeholder: active.placeholder || "",
            }
            : active.isContentEditable
                ? { value: active.innerText, kind: "text", multiline: true, placeholder: "" }
                : null;
    return { top: window === window.top, focused: document.hasFocus(), field };
}

// --- Window Resize Handler -------------------------------------------

/** @param {{tabId: number, width?: number, height?: number}} params */
async function handleResizeWindow(params) {
    // Routed like every other handler. Reading `currentWindow` directly ignored
    // both `tabId` and the pin `select_tab` sets, so with the agent's tab in one
    // window and the user clicked into another, the resize landed on the user's
    // and a screenshot afterwards did not match the viewport that was asked for.
    const tabId = params.tabId;
    // The `tabs.get` below parks on Safari's dialog like every other call that
    // reads the tab, so an ungranted tab rode the bridge timeout here.
    await ensureTabAccess(tabId);
    const tab = await browser.tabs.get(tabId);
    if (!browser.windows) {
        throw toolError("invalid_input", "This browser has no windows to resize (Firefox for Android).", "fix_input");
    }
    await browser.windows.update(tab.windowId, {
        width: params.width,
        height: params.height,
    });
    return `Resized window to ${params.width}x${params.height}`;
}

