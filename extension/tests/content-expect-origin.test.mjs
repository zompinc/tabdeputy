import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { contentScriptSource } from "./helpers/extension-sources.mjs";

const source = contentScriptSource();

// content.js on a page at `origin`. The refusal has to come before the action
// is dispatched: any action that ran here fails some other way, with no DOM.
function loadContent(origin, href = `${origin}/`) {
    let runtimeListener;
    const context = {
        browser: { runtime: { onMessage: { addListener: (fn) => { runtimeListener = fn; } } } },
        document: { visibilityState: "visible" },
        location: { origin, href },
        crypto: globalThis.crypto,
        URL,
        setTimeout,
        clearTimeout,
        window: { addEventListener() {}, removeEventListener() {}, postMessage() {} },
    };
    vm.runInNewContext(source, context);
    return {
        call: (message) => new Promise((resolve) => {
            const handled = runtimeListener(message, {}, resolve);
            if (handled === false) resolve(undefined);
        }),
    };
}

test("a message checked for another origin is refused before it is dispatched", async () => {
    const page = loadContent("https://accounts.example");
    const reply = await page.call({ action: "press_key", params: { key: "Enter" }, expectOrigin: "https://shop.example" });
    assert.equal(reply.errorCode, "page_changed");
    assert.equal(reply.retryable, true);
});

// A page served with a CSP sandbox, or a sandboxed blank frame, has an opaque
// origin. Its address still says which site it is, and a blank frame's
// content is its parent's.
test("a sandboxed page on the checked site is not refused", async () => {
    for (const href of ["https://shop.example/sandboxed", "about:blank", "about:srcdoc"]) {
        const page = loadContent("null", href);
        const reply = await page.call({ action: "ping", params: {}, expectOrigin: "https://shop.example" });
        assert.notEqual(reply?.errorCode, "page_changed", href);
    }
});

test("a sandboxed page on another site is refused", async () => {
    const page = loadContent("null", "https://accounts.example/sandboxed");
    const reply = await page.call({ action: "ping", params: {}, expectOrigin: "https://shop.example" });
    assert.equal(reply.errorCode, "page_changed");
});
