import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

// background-javascript-userscripts.js with a userScripts API that really runs
// the scripts it is given: the compile check in a world of its own, and the
// run in a "page" whose globals persist between calls.
function loadUserScripts({ allowed = true, pageOrigin = "https://app.example", pageHref = `${pageOrigin}/`, pageGlobals = {} }: {
    allowed?: boolean;
    pageOrigin?: string;
    pageHref?: string;
    pageGlobals?: Record<string, unknown>;
} = {}) {
    const page = vm.createContext({ setTimeout, document: { title: "Page" }, location: { origin: pageOrigin, href: pageHref }, ...pageGlobals });
    const probeWorld = vm.createContext({});
    const runs = { MAIN: 0, USER_SCRIPT: 0 };
    const userScripts = {
        getScripts: () => {
            if (!allowed) throw new Error("The userScripts API is not available");
            return Promise.resolve([]);
        },
        configureWorld: async () => {},
        execute: async ({ js, world }: { js: { code: string }[]; world: "MAIN" | "USER_SCRIPT" }) => {
            runs[world] += 1;
            const realm = world === "MAIN" ? page : probeWorld;
            try {
                return [{ result: await vm.runInContext(js[0].code, realm) }];
            } catch (e) {
                // As the browser does when a script doesn't parse.
                return [{ error: String(e) }];
            }
        },
    };
    const context = vm.createContext({ browser: { userScripts }, ensureTabAccess: async () => "https://app.example",
        pageChangedError: () => Object.assign(new Error("page changed"), { code: "page_changed" }),
    });
    vm.runInContext(`${extensionSource("background-javascript-userscripts.js")}
        globalThis.run = runJavaScriptByUserScripts;`, context);
    return { run: (code: string) => context.run({ tabId: 7, code }), runs, page, probeWorld };
}

test("an expression and a function body both run, once, in the page", async () => {
    const t = loadUserScripts();
    assert.equal(await t.run("document.title"), '"Page"');
    assert.equal(await t.run("const a = 2; return a * 21;"), "42");
    assert.equal(await t.run("globalThis.count = (globalThis.count ?? 0) + 1"), "1");
    assert.equal(t.page.count, 1);
    assert.equal(t.runs.MAIN, 3);
});

test("a promise is awaited and a thrown error reported", async () => {
    const t = loadUserScripts();
    assert.equal(await t.run("new Promise((r) => setTimeout(() => r({ ok: 1 }), 5))"), '{"ok":1}');
    await assert.rejects(t.run("throw new Error('boom')"), /boom/);
});

test("code that doesn't compile is reported without running anything in the page", async () => {
    const t = loadUserScripts();
    await assert.rejects(t.run("this is not js"), /SyntaxError/);
    assert.equal(t.runs.MAIN, 0);
});

test("code that closes the wrapper early still only compiles in the check", async () => {
    const t = loadUserScripts();
    await t.run("1)); globalThis.hits = (globalThis.hits ?? 0) + 1; ((0");
    assert.equal(t.probeWorld.hits, undefined);
    assert.ok((t.page.hits ?? 0) <= 1);
    assert.equal(t.runs.MAIN, 1);
});

test("a trailing line comment doesn't swallow the closing brackets", async () => {
    const t = loadUserScripts();
    assert.equal(await t.run("6 * 7 // the answer"), "42");
});

test("without the browser's Allow User Scripts switch, the agent is told what the user must do", async () => {
    const t = loadUserScripts({ allowed: false });
    await assert.rejects(t.run("1"), /Allow User Scripts/);
    assert.equal(t.runs.MAIN + t.runs.USER_SCRIPT, 0);
});

// The tab can navigate between the grant check and the injection; the code
// must not run in whatever page it lands in.
test("code checked for one site doesn't run in a page that moved to another", async () => {
    const t = loadUserScripts({ pageOrigin: "https://bank.example" });
    await assert.rejects(t.run("globalThis.ran = 1"), { code: "page_changed" });
    assert.equal(t.page.ran, undefined);
});

test("a sandboxed page elsewhere can't pass the check with a forged URL", async () => {
    const t = loadUserScripts({
        pageOrigin: "null",
        pageHref: "https://bank.example/",
        pageGlobals: { URL: function () { return { origin: "https://app.example" }; } },
    });
    await assert.rejects(t.run("globalThis.ran = 1"), { code: "page_changed" });
    assert.equal(t.page.ran, undefined);
});

test("a sandboxed page on the checked site still runs", async () => {
    const t = loadUserScripts({ pageOrigin: "null", pageHref: "https://app.example/sandboxed" });
    assert.equal(await t.run("1 + 1"), "2");
});
