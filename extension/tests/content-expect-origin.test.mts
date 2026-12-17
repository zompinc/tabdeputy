import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { contentScriptSource } from "./helpers/extension-sources.mts";

const source = contentScriptSource();

type Message = { action: string; params: Record<string, unknown>; expectOrigin: string };
type Reply = { errorCode?: string; retryable?: boolean } | undefined;
type Listener = (message: Message, sender: object, sendResponse: (reply: Reply) => void) => boolean | undefined;

// content.js on a page at `origin`. The refusal has to come before the action
// is dispatched: any action that ran here fails some other way, with no DOM.
function loadContent(origin: string, href = `${origin}/`) {
    let runtimeListener: Listener;
    const context = {
        browser: { runtime: { onMessage: { addListener: (fn: Listener) => { runtimeListener = fn; } } } },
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
        call: (message: Message) => new Promise<Reply>((resolve) => {
            const handled = runtimeListener!(message, {}, resolve);
            if (handled === false) resolve(undefined);
        }),
    };
}

test("a message checked for another origin is refused before it is dispatched", async () => {
    const page = loadContent("https://accounts.example");
    const reply = await page.call({ action: "press_key", params: { key: "Enter" }, expectOrigin: "https://shop.example" });
    assert.equal(reply!.errorCode, "page_changed");
    assert.equal(reply!.retryable, true);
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
    assert.equal(reply!.errorCode, "page_changed");
});
