import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mjs";

// background-state.js as Firefox (it has runtime.getBrowserInfo) or as a
// Chromium browser with the given brand.
function load({ firefox = false, brand = "Google Chrome" } = {}) {
    const context = vm.createContext({
        URL,
        setTimeout,
        clearTimeout,
        navigator: { userAgentData: { brands: firefox ? [] : [{ brand, version: "1" }] } },
        browser: {
            runtime: firefox ? { getBrowserInfo: async () => ({ version: "1" }) } : {},
            storage: { local: {}, session: {} },
        },
    });
    vm.runInContext(`${extensionSource("background-state.js")}
        globalThis.api = { isRestrictedUrl, restrictedPageError };`, context);
    return context.api;
}

const CHROME_STORE = "https://chrome.google.com/webstore/devconsole";
const CHROME_STORE_NEW = "https://chromewebstore.google.com/detail/x";
const EDGE_STORE = "https://microsoftedge.microsoft.com/addons/detail/x";
const AMO = "https://addons.mozilla.org/en-US/firefox/addon/x/";

test("Firefox refuses only its own store, as Firefox does", () => {
    const t = load({ firefox: true });
    assert.equal(t.isRestrictedUrl(AMO), true);
    for (const url of [CHROME_STORE, CHROME_STORE_NEW, EDGE_STORE]) assert.equal(t.isRestrictedUrl(url), false, url);
});

test("Chrome refuses the Chrome Web Store, not the others", () => {
    const t = load();
    assert.equal(t.isRestrictedUrl(CHROME_STORE), true);
    assert.equal(t.isRestrictedUrl(CHROME_STORE_NEW), true);
    assert.equal(t.isRestrictedUrl(EDGE_STORE), false);
    assert.equal(t.isRestrictedUrl(AMO), false);
});

test("Edge refuses its own store too", () => {
    const t = load({ brand: "Microsoft Edge" });
    assert.equal(t.isRestrictedUrl(EDGE_STORE), true);
    assert.equal(t.isRestrictedUrl(CHROME_STORE_NEW), true);
    assert.equal(t.isRestrictedUrl(AMO), false);
});

test("The refusal names the store, not its scheme", () => {
    const t = load();
    const store = t.restrictedPageError(CHROME_STORE_NEW).message;
    assert.match(store, /^tabdeputy never acts on chromewebstore\.google\.com:/);
    assert.match(t.restrictedPageError("chrome://settings/").message, /^tabdeputy never acts on chrome pages:/);
});
