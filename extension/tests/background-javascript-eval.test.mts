import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

function noEvent() {
    return { addListener() {}, removeListener() {}, hasListener: () => false };
}

// Firefox's javascript_tool with a page whose CSP refuses to compile strings.
// `executeScript` records the world each injection asked for and answers the
// probe with "refused" in the page's world.
type Injection = { func: (...args: unknown[]) => unknown; args: unknown[]; world?: string };

function loadEval(calls: string[]) {
    const tab = { id: 7, windowId: 3, active: true, url: "https://strict.example/", title: "", status: "complete" };
    const browser = {
        runtime: { getManifest: () => ({ version: "0" }) },
        webNavigation: { onCommitted: noEvent(), onCompleted: noEvent(), onErrorOccurred: noEvent(), onBeforeNavigate: noEvent() },
        permissions: { contains: async () => true },
        storage: { onChanged: noEvent(), local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {} } },
        tabs: { get: async () => ({ ...tab }), onUpdated: noEvent(), onRemoved: noEvent() },
        scripting: {
            executeScript: async ({ func, world }: Injection) => {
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
    return (code: string) => context.api.runJavaScriptByEval({ tabId: 7, code });
}

// The extension's isolated world holds tabdeputy's own APIs, `storage.local`
// among them, where its settings and the PIN record live. The agent's code
// must never run there, whatever the page's CSP says.
test("a page that refuses evaluation is refused, and nothing runs in the isolated world", async () => {
    const calls: string[] = [];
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
        scripting: { executeScript: async ({ func, args }: Injection) => [{ result: await func(...args) }] },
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

// A page world for the injected functions to really run in, at `location`,
// with `pageGlobals` (the page's own versions of builtins) swapped in only
// while they run, since the background shares this realm in the test.
function loadPageEval(location: { origin: string; href: string }, pageGlobals: Record<string, unknown> = {}) {
    const tab = { id: 7, url: "https://app.example/", status: "complete" };
    const context = vm.createContext({ URL, setTimeout, clearTimeout, console, crypto, navigator: { platform: "Win32" }, location });
    const browser = {
        runtime: { getManifest: () => ({ version: "0" }) },
        webNavigation: { onCommitted: noEvent(), onCompleted: noEvent(), onErrorOccurred: noEvent(), onBeforeNavigate: noEvent() },
        permissions: { contains: async () => true },
        storage: { onChanged: noEvent(), local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {} } },
        tabs: { get: async () => ({ ...tab }), onUpdated: noEvent(), onRemoved: noEvent() },
        scripting: {
            executeScript: async ({ func, args }: Injection) => {
                const saved = Object.fromEntries(Object.keys(pageGlobals).map((k) => [k, context[k]]));
                Object.assign(context, pageGlobals);
                try {
                    return [{ result: await func(...args) }];
                } finally {
                    Object.assign(context, saved);
                }
            },
        },
    };
    context.browser = browser;
    const files = ["background-config.js", "background-state.js", "url-redaction.js", "background-javascript-eval.js"];
    vm.runInContext(`${files.map((f) => extensionSource(f)).join("\n")}
        allSitesGranted = true;
        globalThis.api = { runJavaScriptByEval };`, context);
    return { context, run: (code: string) => context.api.runJavaScriptByEval({ tabId: 7, code }) };
}

// The probe compiles the agent's code with the page's own `Function`, so a
// page the tab moved to would see the code, and whatever it holds.
test("a page the tab moved to never sees the agent's code", async () => {
    const seen: string[] = [];
    const { run } = loadPageEval({ origin: "https://bank.example", href: "https://bank.example/" }, {
        Function: function (source: string) { seen.push(source); return () => Promise.resolve(); },
    });
    await assert.rejects(run("secret()"), { code: "page_changed" });
    assert.deepEqual(seen, []);
});

// A sandboxed page has an opaque origin, and the page's own builtins can lie
// about its address.
test("a sandboxed page elsewhere can't pass the check with a forged URL", async () => {
    const { run, context } = loadPageEval({ origin: "null", href: "https://bank.example/" }, {
        URL: function () { return { origin: "https://app.example" }; },
    });
    await assert.rejects(run("globalThis.ran = 1"), { code: "page_changed" });
    assert.equal(context.ran, undefined);
});

test("a sandboxed page on the checked site still runs", async () => {
    const { run } = loadPageEval({ origin: "null", href: "https://app.example/sandboxed" });
    assert.equal(await run("1 + 1"), "2");
});
