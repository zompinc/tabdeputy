import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

function noEvent() {
    return { addListener() {}, removeListener() {}, hasListener: () => false };
}

// Firefox's planner with a fake browser that has no debugger, one tab whose
// active state and window focus the test sets, and a content script stand-in
// that records what it was sent.
type PagePoint = { deviceX?: number; deviceY?: number; viewportX: number; viewportY: number; x?: number };

function loadPlanner({ active = true, focused = true, allowed = true, points }: {
    active?: boolean;
    focused?: boolean;
    allowed?: boolean;
    points?: { from: PagePoint };
} = {}) {
    const sent = [];
    const browser = {
        runtime: { getManifest: () => ({ version: "0" }) },
        webNavigation: { onCommitted: noEvent(), onCompleted: noEvent(), onErrorOccurred: noEvent(), onBeforeNavigate: noEvent() },
        permissions: { contains: async () => true },
        storage: { onChanged: noEvent(), local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {} } },
        tabs: {
            get: async (id: number) => ({ id, windowId: 3, active, url: "https://site.example/", status: "complete" }),
            onUpdated: noEvent(),
            onRemoved: noEvent(),
        },
        windows: { get: async (id: number) => ({ id, focused }) },
    };
    const context = vm.createContext({ browser, URL, setTimeout, clearTimeout, console, crypto, navigator: { platform: "Win32" } });
    const files = ["background-config.js", "background-state.js", "url-redaction.js", "background-tabs.js", "background-navigation.js", "background-trusted.js", "background-native.js"];
    vm.runInContext(`${files.map((f) => extensionSource(f)).join("\n")}
        allSitesGranted = true;
        settings.allowNativeInput = ${allowed};
        globalThis.sent = [];
        function frameOfTarget() { return null; }
        async function sendToContentScript(tabId, message) {
            globalThis.sent.push(message);
            if (message.action === "native_pointer_points") return ${JSON.stringify(points ?? null)};
            return null;
        }
        globalThis.api = { NATIVE_PLANNERS, sent: globalThis.sent };`, context);
    return { plan: (action: string, params: Record<string, unknown>) => context.api.NATIVE_PLANNERS.get(action)({ tabId: 7, ...params }), sent: context.api.sent };
}

const POINT = { deviceX: 300, deviceY: 200, viewportX: 100, viewportY: 50 };

test("a click is planned at the element's screen point", async () => {
    const { plan } = loadPlanner({ points: { from: { ...POINT, x: 1 } } });
    assert.deepEqual(JSON.parse(JSON.stringify(await plan("click", { uid: "e1", doubleClick: true }))), {
        nativeInput: { kind: "pointer", action: "click", from: POINT, clicks: 2 },
    });
});

test("nothing is planned until the user turns real input on", async () => {
    const { plan, sent } = loadPlanner({ allowed: false, points: { from: POINT } });
    await assert.rejects(plan("click", { uid: "e1" }), { code: "trusted_input_off" });
    assert.equal(sent.length, 0, "the page was not touched");
});

test("a tab that is not in front is refused, since real input goes to the front", async () => {
    for (const state of [{ active: false }, { focused: false }]) {
        const { plan } = loadPlanner({ ...state, points: { from: POINT } });
        await assert.rejects(plan("click", { uid: "e1" }), { code: "native_input_not_front" });
    }
});

test("a page without screen coordinates is refused rather than guessed", async () => {
    const { plan } = loadPlanner({ points: { from: { viewportX: 1, viewportY: 2 } } });
    await assert.rejects(plan("hover", { uid: "e1" }), { code: "native_input_unsupported" });
});

test("typing is text, and named keys and shortcuts are virtual keys", async () => {
    const { plan } = loadPlanner();
    const typed = await plan("type_text", { uid: "e1", text: "héllo", clearFirst: true, submitKey: "Enter" });
    assert.deepEqual(JSON.parse(JSON.stringify(typed.nativeInput.steps)), [
        { type: "key", vk: 65, modifiers: 2 },
        { type: "key", vk: 8, modifiers: 0 },
        { type: "text", text: "héllo" },
        { type: "key", vk: 13, modifiers: 0 },
    ]);
    const plain = await plan("press_key", { key: "a" });
    assert.deepEqual(JSON.parse(JSON.stringify(plain.nativeInput.steps)), [{ type: "text", text: "a" }],
        "a printable key is typed as its character, whatever the layout");
});

test("shortcuts that act on Firefox or Windows are refused; page keys pass", async () => {
    const { plan } = loadPlanner();
    for (const key of ["Control+w", "Control+Shift+T", "Alt+F4", "Meta+l", "Alt+f", "F12", "Control+l", "Control+3", "Control+Tab"]) {
        await assert.rejects(plan("press_key", { key }), { code: "native_key_refused" }, key);
    }
    for (const key of ["Control+a", "Control+c", "Control+z", "Alt+Shift+s", "Enter", "Escape", "F5", "Shift+Tab", "ArrowDown"]) {
        await plan("press_key", { key });
    }
});

// Real keys paste the user's own clipboard, which may hold a password or
// anything else they copied, into a page the agent can then read.
test("trusted keys that paste the user's clipboard are refused", async () => {
    const { plan } = loadPlanner();
    for (const key of ["Control+v", "Control+V", "Control+Shift+v", "Shift+Insert"]) {
        await assert.rejects(plan("press_key", { key }), { code: "native_key_refused" }, key);
    }
});

// Shift+F10 opens Firefox's context menu, whose Paste and Inspect items reach
// the clipboard and DevTools. A function key with a modifier is the browser's.
test("function keys with a modifier are refused", async () => {
    const { plan } = loadPlanner();
    for (const key of ["Shift+F10", "Control+F10", "Shift+F1", "Control+Shift+F5"]) {
        await assert.rejects(plan("press_key", { key }), { code: "native_key_refused" }, key);
    }
});
