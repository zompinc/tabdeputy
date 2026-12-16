import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mjs";

function noEvent() {
    return { addListener() {}, removeListener() {}, hasListener: () => false };
}

// Firefox's javascript_tool with a page whose CSP refuses to compile strings.
// `executeScript` records the world each injection asked for and answers the
// probe with "refused" in the page's world.
function loadEval(calls) {
    const tab = { id: 7, windowId: 3, active: true, url: "https://strict.example/", title: "", status: "complete" };
    const browser = {
        runtime: { getManifest: () => ({ version: "0" }) },
        webNavigation: { onCommitted: noEvent(), onCompleted: noEvent(), onErrorOccurred: noEvent(), onBeforeNavigate: noEvent() },
        permissions: { contains: async () => true },
        storage: { onChanged: noEvent(), local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {} } },
        tabs: { get: async () => ({ ...tab }), onUpdated: noEvent(), onRemoved: noEvent() },
        scripting: {
            executeScript: async ({ func, world }) => {
                calls.push(`${world}:${func.name}`);
                if (func.name === "probeUserCode") return [{ result: world === "MAIN" ? "refused" : "statements" }];
                return [{ result: { ok: true, value: "ran" } }];
            },
        },
    };
    const context = vm.createContext({ browser, URL, setTimeout, clearTimeout, console, crypto, navigator: { platform: "Win32" } });
    const files = ["background-config.js", "background-state.js", "url-redaction.js", "background-javascript-eval.js"];
    vm.runInContext(`${files.map((f) => extensionSource(f)).join("\n")}
        allSitesGranted = true;
        globalThis.api = { runJavaScriptByEval };`, context);
    return (code) => context.api.runJavaScriptByEval({ tabId: 7, code });
}

// The extension's isolated world holds tabhand's own APIs, `storage.local`
// among them, where its settings and the PIN record live. The agent's code
// must never run there, whatever the page's CSP says.
test("a page that refuses evaluation is refused, and nothing runs in the isolated world", async () => {
    const calls = [];
    const run = loadEval(calls);
    await assert.rejects(run("browser.storage.local.set({ settings: {} })"), /Content Security Policy/);
    assert.deepEqual(calls, ["MAIN:probeUserCode"]);
});

// The tab can navigate between the grant check and the injection; the code
// must not run in whatever page it lands in.
test("code checked for one site doesn't run in a page that moved to another", async () => {
    const tab = { id: 7, url: "https://app.example/", status: "complete" };
    const browser = {
        runtime: { getManifest: () => ({ version: "0" }) },
        webNavigation: { onCommitted: noEvent(), onCompleted: noEvent(), onErrorOccurred: noEvent(), onBeforeNavigate: noEvent() },
        permissions: { contains: async () => true },
        storage: { onChanged: noEvent(), local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {} } },
        tabs: { get: async () => ({ ...tab }), onUpdated: noEvent(), onRemoved: noEvent() },
        scripting: { executeScript: async ({ func, args }) => [{ result: await func(...args) }] },
    };
    const context = vm.createContext({
        browser, URL, setTimeout, clearTimeout, console, crypto, navigator: { platform: "Win32" },
        location: { origin: "https://bank.example", href: "https://bank.example/" },
    });
    const files = ["background-config.js", "background-state.js", "url-redaction.js", "background-javascript-eval.js"];
    vm.runInContext(`${files.map((f) => extensionSource(f)).join("\n")}
        allSitesGranted = true;
        globalThis.api = { runJavaScriptByEval };`, context);
    await assert.rejects(context.api.runJavaScriptByEval({ tabId: 7, code: "globalThis.ran = 1" }), { code: "page_changed" });
    assert.equal(context.ran, undefined);
});
