import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

// background-state.js's `fromExtensionPage`, with the extension's base URL and
// id as Safari gives them; `safari: false` is the same check in another browser.
function loadSenderCheck({ safari = true } = {}) {
    const context = vm.createContext({
        URL,
        IS_SAFARI: safari,
        browser: {
            runtime: {
                id: "com.zomp.tabdeputy.Extension (UNSIGNED)",
                getURL: (path: string) => `safari-web-extension://D1607E34-B7DC-45FE-A313-EC4CC908FC6B/${path}`,
            },
        },
    });
    vm.runInContext(`${extensionSource("background-state.js")}
        globalThis.api = { fromExtensionPage };`, context);
    return context.api.fromExtensionPage;
}

test("a page of the extension's own counts, whatever the case of its host", () => {
    const fromExtensionPage = loadSenderCheck();
    const id = "com.zomp.tabdeputy.Extension (UNSIGNED)";
    assert.equal(fromExtensionPage({ id, url: "safari-web-extension://D1607E34-B7DC-45FE-A313-EC4CC908FC6B/options.html" }), true);
    assert.equal(fromExtensionPage({ id, url: "safari-web-extension://d1607e34-b7dc-45fe-a313-ec4cc908fc6b/popup.html" }), true);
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
    assert.equal(fromExtensionPage({}), false);
    assert.equal(fromExtensionPage(undefined), false);
});

test("Safari's popup message, which carries only the extension's id, counts", () => {
    const fromExtensionPage = loadSenderCheck();
    const id = "com.zomp.tabdeputy.Extension (UNSIGNED)";
    // As Safari 17.6 sends it from the toolbar popup.
    assert.equal(fromExtensionPage({ id, origin: "null" }), true);
    assert.equal(fromExtensionPage({ id: "another.extension", origin: "null" }), false);
    // A content script, as Safari 17.6 sends it, still does not.
    const content = { id, tab: { id: 5, url: "https://example.com/" }, frameId: 0, url: "https://example.com/", origin: "https://example.com" };
    assert.equal(fromExtensionPage(content), false);
    assert.equal(fromExtensionPage({ id, frameId: 0 }), false);
});

test("a message with no url, tab or frame counts only without a web origin", () => {
    const fromExtensionPage = loadSenderCheck();
    const id = "com.zomp.tabdeputy.Extension (UNSIGNED)";
    assert.equal(fromExtensionPage({ id }), true);
    assert.equal(fromExtensionPage({ id, origin: null }), true);
    assert.equal(fromExtensionPage({ id, origin: "https://example.com" }), false);
});

test("in other browsers only the sender's own url counts", () => {
    const fromExtensionPage = loadSenderCheck({ safari: false });
    const id = "com.zomp.tabdeputy.Extension (UNSIGNED)";
    const base = "safari-web-extension://D1607E34-B7DC-45FE-A313-EC4CC908FC6B/";
    assert.equal(fromExtensionPage({ id, url: `${base}options.html` }), true);
    assert.equal(fromExtensionPage({ id, frameId: 0, tab: { id: 3, url: `${base}options.html` } }), false);
    assert.equal(fromExtensionPage({ id }), false);
    assert.equal(fromExtensionPage({ id, origin: "null" }), false);
});
