import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mjs";

// background-state.js's `fromExtensionPage`, with the extension's base URL and
// id as Safari gives them.
function loadSenderCheck() {
    const context = vm.createContext({
        URL,
        browser: {
            runtime: {
                id: "com.zomp.tabdeputy.Extension (UNSIGNED)",
                getURL: (path) => `safari-web-extension://D1607E34-B7DC-45FE-A313-EC4CC908FC6B/${path}`,
            },
        },
    });
    vm.runInContext(`${extensionSource("background-state.js")}
        globalThis.api = { fromExtensionPage };`, context);
    return context.api.fromExtensionPage;
}

test("a page of the extension's own counts, whatever the case of its host", () => {
    const fromExtensionPage = loadSenderCheck();
    assert.equal(fromExtensionPage({ url: "safari-web-extension://D1607E34-B7DC-45FE-A313-EC4CC908FC6B/options.html" }), true);
    assert.equal(fromExtensionPage({ url: "safari-web-extension://d1607e34-b7dc-45fe-a313-ec4cc908fc6b/popup.html" }), true);
});

test("a content script does not count", () => {
    const fromExtensionPage = loadSenderCheck();
    const id = "com.zomp.tabdeputy.Extension (UNSIGNED)";
    assert.equal(fromExtensionPage({ id, url: "https://example.com/", tab: { id: 3 } }), false);
    assert.equal(fromExtensionPage({ id, tab: { id: 3 } }), false);
});

test("Safari's page message, which carries no url, counts by its tab's", () => {
    const fromExtensionPage = loadSenderCheck();
    const id = "com.zomp.tabdeputy.Extension (UNSIGNED)";
    // As Safari 17.6 sends it from the options page.
    const page = { id, frameId: 0, origin: null, tab: { id: 3, url: "safari-web-extension://D1607E34-B7DC-45FE-A313-EC4CC908FC6B/options.html" } };
    assert.equal(fromExtensionPage(page), true);
    assert.equal(fromExtensionPage({ id, frameId: 0, tab: { id: 4, url: "https://example.com/" } }), false);
    assert.equal(fromExtensionPage({ id }), false);
    assert.equal(fromExtensionPage({}), false);
    assert.equal(fromExtensionPage(undefined), false);
});
