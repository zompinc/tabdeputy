import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

// background-trusted.js and background-page.js with the globals they take
// from the other background files stubbed.
type FakeEvent = { addListener(): void };
type FakeBrowser = {
    runtime: { getManifest: () => { permissions: string[] } };
    windows?: {
        get: () => Promise<{ state: string }>;
        update: (windowId: number, change: { state: string }) => Promise<void>;
    };
    permissions: { contains: () => Promise<boolean> };
    storage: { onChanged: FakeEvent };
    tabs: {
        get: (tabId: number) => Promise<{ id: number; active: boolean; windowId: number; url: string }>;
        captureVisibleTab: (windowId: number) => Promise<string>;
        onUpdated: FakeEvent;
        onRemoved: FakeEvent;
    };
};
type CodedError = Error & { code?: string };

function loadScreenshot({ manifest, allSitesGranted = false, windowState = "normal", urlAfterCapture = null, noWindowsApi = false }: {
    manifest: { permissions: string[] };
    allSitesGranted?: boolean;
    windowState?: string;
    urlAfterCapture?: string | null;
    noWindowsApi?: boolean;
}) {
    let captureDone = false;
    const checkedUrl = "https://app.example/";
    const captured: number[] = [];
    const restored: [number, string][] = [];
    const browser: FakeBrowser = {
        runtime: { getManifest: () => manifest },
        windows: {
            get: async () => ({ state: windowState }),
            update: async (windowId: number, change: { state: string }) => { restored.push([windowId, change.state]); },
        },
        permissions: { contains: async () => false },
        storage: { onChanged: { addListener() {} } },
        tabs: {
            get: async (tabId: number) => ({ id: tabId, active: true, windowId: 1, url: captureDone && urlAfterCapture ? urlAfterCapture : checkedUrl }),
            // Records the call, then stops there: what follows is not tested.
            captureVisibleTab: async (windowId: number) => {
                captured.push(windowId);
                captureDone = true;
                if (urlAfterCapture) return "data:image/png;base64,AAAA";
                throw new Error("captured");
            },
            onUpdated: { addListener() {} },
            onRemoved: { addListener() {} },
        },
    };
    // Firefox for Android has no windows API.
    if (noWindowsApi) delete browser.windows;
    const context = vm.createContext({
        browser,
        navigator: { platform: "" },
        allSitesGranted,
        captures: new Map(),
        settings: { allowTrustedInput: false },
        SCREENSHOT_TOP_FRAME_ONLY: "",
        requireTopFrameTarget() {},
        ensureTabAccess: async () => "https://app.example",
        originOfUrl: (url: string) => new URL(url).origin,
        pageChangedError: () => Object.assign(new Error("page changed"), { code: "page_changed" }),
        capturePageContext: async () => ({}),
        assertTabShowing: async () => {},
        withPermissionDeadline: (promise: Promise<unknown>) => promise,
        toolError(code: string, message: string) {
            const error: CodedError = new Error(message);
            error.code = code;
            return error;
        },
    });
    vm.runInContext(`${extensionSource("background-trusted.js")}
        ${extensionSource("background-page.js")}
        globalThis.api = { handleScreenshot };`, context);
    return { api: context.api, captured, restored };
}

test("on Chromium with the debugger switch off, a screenshot asks for it instead of failing in the browser", async () => {
    const { api, captured } = loadScreenshot({ manifest: { permissions: ["debugger"] } });
    await assert.rejects(api.handleScreenshot({ tabId: 7 }), (error: CodedError) => {
        assert.equal(error.code, "trusted_input_off");
        assert.match(error.message, /options/);
        return true;
    });
    assert.deepEqual(captured, []);
});

test("without a windows API, as on Firefox for Android, a screenshot captures the tab", async () => {
    const { api, captured } = loadScreenshot({ manifest: { permissions: [] }, noWindowsApi: true });
    await assert.rejects(api.handleScreenshot({ tabId: 7 }), /captured/);
    assert.deepEqual(captured, [1]);
});

test("a minimized window is refused at once, or restored for ask_human", async () => {
    const minimized = { manifest: { permissions: [] }, windowState: "minimized" };
    const refused = loadScreenshot(minimized);
    await assert.rejects(refused.api.handleScreenshot({ tabId: 7 }), (error: CodedError) => error.code === "page_not_drawn");
    assert.deepEqual(refused.captured, []);

    const restoring = loadScreenshot(minimized);
    await assert.rejects(restoring.api.handleScreenshot({ tabId: 7, restoreWindow: true }), /captured/);
    assert.deepEqual(restoring.restored, [[1, "normal"]]);
    assert.deepEqual(restoring.captured, [1]);
});

test("in a browser without a debugger, a screenshot uses the tab capture", async () => {
    const { api, captured } = loadScreenshot({ manifest: { permissions: [] } });
    await assert.rejects(api.handleScreenshot({ tabId: 7 }), /captured/);
    assert.deepEqual(captured, [1]);
});

// cropAndScalePng with the canvas stubbed: records which part of the capture
// is drawn into the output.
function loadCrop(bitmapWidth: number, bitmapHeight: number) {
    const drawn: unknown[][] = [];
    const context = vm.createContext({
        atob, btoa, Blob, Uint8Array, String,
        createImageBitmap: async () => ({ width: bitmapWidth, height: bitmapHeight, close() {} }),
        OffscreenCanvas: class {
            constructor(width: number, height: number) { Object.assign(this, { width, height }); }
            getContext() { return { drawImage: (...args: unknown[]) => drawn.push(args.slice(1, 5)) }; }
            async convertToBlob() { return new Blob([new Uint8Array([1])]); }
        },
        toolError(code: string, message: string) { return Object.assign(new Error(message), { code }); },
    });
    vm.runInContext(`${extensionSource("background-page.js")}
        globalThis.api = { cropAndScalePng };`, context);
    return { api: context.api, drawn };
}

test("an element crop cut short by the viewport's edge keeps its far side where it was", async () => {
    // At 150%, an element 8 CSS px from the left with 16 px of padding starts
    // 12 device px before the capture does.
    const { api, drawn } = loadCrop(1920, 800);
    await api.cropAndScalePng(btoa("png"), { x: -12, y: 74, width: 350, height: 170 }, 1);
    assert.deepEqual(drawn, [[0, 74, 338, 170]]);
});

// readFocusedField runs in each frame: here against a document whose focused
// element is `active`.
type FakeElement = {
    tagName: string;
    type?: string;
    value?: string;
    placeholder?: string;
    isContentEditable?: boolean;
    innerText?: string;
    disabled?: boolean;
    shadowRoot?: { activeElement: FakeElement };
    getAttribute?: (name: string) => string | null;
};

function loadFocused(active: FakeElement | null = null, { top = true, focused = true }: { top?: boolean; focused?: boolean } = {}) {
    const window: { top?: object } = {};
    window.top = top ? window : {};
    const context = vm.createContext({
        document: { activeElement: active, hasFocus: () => focused },
        window,
    });
    vm.runInContext(`${extensionSource("background-page.js")}
        globalThis.api = { readFocusedField, pickFocusedField };`, context);
    return context.api;
}
// Elements have no position unless the test gives one.
const fieldOf = (active: FakeElement) => loadFocused(active).readFocusedField().field;

test("the focused field is read for the phone page to mirror", () => {
    assert.deepEqual(
        JSON.parse(JSON.stringify(fieldOf({
            tagName: "INPUT", type: "text", value: "Jo", placeholder: "Name",
        }))),
        { value: "Jo", kind: "text", multiline: false, placeholder: "Name" },
    );
    assert.equal(fieldOf({ tagName: "INPUT", type: "password", value: "x" }).kind, "password");
    assert.equal(fieldOf({ tagName: "TEXTAREA", value: "a\nb" }).multiline, true);
    assert.equal(fieldOf({ tagName: "DIV", isContentEditable: true, innerText: "hi" }).value, "hi");
    assert.equal(fieldOf({ tagName: "INPUT", type: "checkbox" }), null);
    assert.equal(fieldOf({ tagName: "INPUT", type: "text", disabled: true }), null);
    assert.equal(fieldOf({ tagName: "BODY" }), null);
    const inner = ({ tagName: "INPUT", type: "search", value: "q" });
    assert.equal(fieldOf({ tagName: "MY-BOX", shadowRoot: { activeElement: inner } }).value, "q");
});

// The hand-off's link is given to the agent so that it can send it on, so
// anything the page can fetch, the agent can too: a secret's value must never
// leave the browser.
test("a secret field's value is never read for the phone page", () => {
    const attrs = (map: Record<string, string>) => (name: string) => map[name] ?? null;
    const secrets = [
        { tagName: "INPUT", type: "password", value: "hunter2", getAttribute: attrs({}) },
        { tagName: "INPUT", type: "text", value: "4111111111111111", getAttribute: attrs({ autocomplete: "cc-number" }) },
        { tagName: "INPUT", type: "text", value: "123456", getAttribute: attrs({ name: "otp" }) },
    ];
    for (const active of secrets) {
        const field = fieldOf(active);
        assert.equal(field.value, "", `${JSON.stringify(active)} should not be read`);
        assert.equal(field.withheld, true);
    }
    const plain = fieldOf({ tagName: "INPUT", type: "text", value: "Jo", getAttribute: attrs({ name: "first" }) });
    assert.equal(plain.value, "Jo");
    assert.equal(plain.withheld, undefined);
});

test("the field is taken from the top frame, else the focused frame, else the only one", () => {
    const { pickFocusedField } = loadFocused();
    const at = (value: string, top: boolean, focused: boolean) => ({ top, focused, field: { value } });
    const none = { top: true, focused: false, field: null };
    assert.equal(pickFocusedField([at("top", true, false), at("frame", false, true)]).value, "top");
    assert.equal(pickFocusedField([none, at("a", false, false), at("b", false, true)]).value, "b");
    assert.equal(pickFocusedField([none, at("only", false, false)]).value, "only");
    assert.equal(pickFocusedField([none, at("a", false, false), at("b", false, false)]), null);
    assert.equal(pickFocusedField([none, undefined]), null);
});

// The page can navigate between the grant check and the capture, and the
// capture would then show a site the user never allowed.
test("a screenshot of a tab that moved to another site is refused", async () => {
    const { api } = loadScreenshot({ manifest: { permissions: [] }, allSitesGranted: true, urlAfterCapture: "https://bank.example/acct" });
    await assert.rejects(api.handleScreenshot({ tabId: 7 }), { code: "page_changed" });
});
