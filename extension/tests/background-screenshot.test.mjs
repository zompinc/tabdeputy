import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mjs";

// background-trusted.js and background-page.js with the globals they take
// from the other background files stubbed.
function loadScreenshot({ manifest, allSitesGranted = false }) {
    const captured = [];
    const browser = {
        runtime: { getManifest: () => manifest },
        permissions: { contains: async () => false },
        storage: { onChanged: { addListener() {} } },
        tabs: {
            get: async (tabId) => ({ id: tabId, active: true, windowId: 1 }),
            // Records the call, then stops there: what follows is not tested.
            captureVisibleTab: async (windowId) => {
                captured.push(windowId);
                throw new Error("captured");
            },
            onUpdated: { addListener() {} },
            onRemoved: { addListener() {} },
        },
    };
    const context = vm.createContext({
        browser,
        navigator: { platform: "" },
        allSitesGranted,
        captures: new Map(),
        settings: { allowTrustedInput: false },
        SCREENSHOT_TOP_FRAME_ONLY: "",
        requireTopFrameTarget() {},
        ensureTabAccess: async () => {},
        capturePageContext: async () => ({}),
        assertTabShowing: async () => {},
        withPermissionDeadline: (promise) => promise,
        toolError(code, message) {
            const error = new Error(message);
            error.code = code;
            return error;
        },
    });
    vm.runInContext(`${extensionSource("background-trusted.js")}
        ${extensionSource("background-page.js")}
        globalThis.api = { handleScreenshot };`, context);
    return { api: context.api, captured };
}

test("on Chromium with the debugger switch off, a screenshot asks for it instead of failing in the browser", async () => {
    const { api, captured } = loadScreenshot({ manifest: { permissions: ["debugger"] } });
    await assert.rejects(api.handleScreenshot({ tabId: 7 }), (error) => {
        assert.equal(error.code, "trusted_input_off");
        assert.match(error.message, /options/);
        return true;
    });
    assert.deepEqual(captured, []);
});

test("in a browser without a debugger, a screenshot uses the tab capture", async () => {
    const { api, captured } = loadScreenshot({ manifest: { permissions: [] } });
    await assert.rejects(api.handleScreenshot({ tabId: 7 }), /captured/);
    assert.deepEqual(captured, [1]);
});

// cropAndScalePng with the canvas stubbed: records which part of the capture
// is drawn into the output.
function loadCrop(bitmapWidth, bitmapHeight) {
    const drawn = [];
    const context = vm.createContext({
        atob, btoa, Blob, Uint8Array, String,
        createImageBitmap: async () => ({ width: bitmapWidth, height: bitmapHeight, close() {} }),
        OffscreenCanvas: class {
            constructor(width, height) { Object.assign(this, { width, height }); }
            getContext() { return { drawImage: (...args) => drawn.push(args.slice(1, 5)) }; }
            async convertToBlob() { return new Blob([new Uint8Array([1])]); }
        },
        toolError(code, message) { return Object.assign(new Error(message), { code }); },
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

// readPageContext runs in the page: here against a document whose focused
// element is `active`.
function typingFor(active) {
    const context = vm.createContext({
        document: { activeElement: active, visibilityState: "visible", hasFocus: () => true },
        window: { innerWidth: 800, innerHeight: 600, devicePixelRatio: 1 },
    });
    vm.runInContext(`${extensionSource("background-page.js")}
        globalThis.read = readPageContext;`, context);
    return context.read().typing;
}

test("a screenshot says whether typed text has a field to go to", () => {
    assert.equal(typingFor({ tagName: "INPUT", type: "text" }), "field");
    assert.equal(typingFor({ tagName: "INPUT", type: "checkbox" }), "none");
    assert.equal(typingFor({ tagName: "INPUT", type: "text", readOnly: true }), "none");
    assert.equal(typingFor({ tagName: "TEXTAREA" }), "field");
    assert.equal(typingFor({ tagName: "DIV", isContentEditable: true }), "field");
    assert.equal(typingFor({ tagName: "BODY" }), "none");
    assert.equal(typingFor({ tagName: "IFRAME" }), "frame");
    const inner = { tagName: "INPUT", type: "search" };
    assert.equal(typingFor({ tagName: "MY-BOX", shadowRoot: { activeElement: inner } }), "field");
});
