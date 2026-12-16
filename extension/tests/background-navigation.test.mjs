import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mjs";

function noEvent() {
    return { addListener() {}, removeListener() {}, hasListener: () => false };
}

// One tab and a `tabs.onUpdated` the test drives. `onUpdate` runs when
// `tabs.update` is called, with `emit` to send the events a browser would.
function loadNavigation({ url, onUpdate }) {
    const listeners = new Set();
    const tab = { id: 7, windowId: 3, active: true, url, title: "", status: "complete" };
    const emit = (changeInfo, state = {}) => {
        Object.assign(tab, state);
        for (const listener of [...listeners]) listener(tab.id, changeInfo, { ...tab });
    };
    const browser = {
        runtime: { getManifest: () => ({ version: "0" }) },
        webNavigation: { onCommitted: noEvent(), onCompleted: noEvent(), onErrorOccurred: noEvent(), onBeforeNavigate: noEvent() },
        permissions: { contains: async () => true },
        storage: { onChanged: noEvent(), local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {} } },
        tabs: {
            get: async () => ({ ...tab }),
            update: async () => { onUpdate(emit); },
            onUpdated: { addListener: (l) => listeners.add(l), removeListener: (l) => listeners.delete(l), hasListener: () => false },
            onRemoved: noEvent(),
        },
    };
    const context = vm.createContext({ browser, URL, setTimeout, clearTimeout, console, crypto, navigator: { platform: "Win32" } });
    const files = ["background-config.js", "background-state.js", "url-redaction.js", "background-tabs.js", "background-navigation.js"];
    vm.runInContext(`${files.map((f) => extensionSource(f)).join("\n")}
        allSitesGranted = true;
        globalThis.api = { handleNavigate };`, context);
    return (params) => context.api.handleNavigate({ tabId: 7, ...params });
}

test("navigate answers with the page it loaded, not the one it left", async () => {
    // Firefox for Android: as the navigation starts, the page being left is
    // reported loading and then complete while the tab itself still says
    // loading. The new page's address and its own complete come later.
    const navigate = loadNavigation({
        url: "https://old.example/",
        onUpdate(emit) {
            emit({ status: "loading" }, { status: "loading" });
            emit({ status: "complete" });
            setTimeout(() => emit({ url: "https://new.example/" }, { url: "https://new.example/" }), 30);
            setTimeout(() => emit({ status: "complete" }, { status: "complete", title: "New" }), 60);
        },
    });
    const result = await navigate({ url: "https://new.example/" });
    assert.match(result, /^Navigated to https:\/\/new\.example\//);
});

test("navigate still answers when the load completes normally", async () => {
    const navigate = loadNavigation({
        url: "https://old.example/",
        onUpdate(emit) {
            setTimeout(() => emit({ status: "loading" }, { status: "loading" }), 5);
            setTimeout(() => emit({ url: "https://new.example/" }, { url: "https://new.example/" }), 10);
            setTimeout(() => emit({ status: "complete" }, { status: "complete" }), 20);
        },
    });
    assert.match(await navigate({ url: "https://new.example/" }), /^Navigated to https:\/\/new\.example\//);
});

test("a reload of the same address answers once it completes", async () => {
    const navigate = loadNavigation({
        url: "https://same.example/",
        onUpdate(emit) {
            setTimeout(() => emit({ status: "loading" }, { status: "loading" }), 5);
            setTimeout(() => emit({ status: "complete" }, { status: "complete" }), 20);
        },
    });
    assert.match(await navigate({ url: "https://same.example/" }), /^Navigated to https:\/\/same\.example\//);
});
