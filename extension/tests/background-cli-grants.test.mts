import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

type CodedError = Error & { code?: string };

// background-state.js and background-cli-grants.js, with a browser that
// grants `browserGrants` and keeps storage in plain objects.
function loadCliGrants({ browserGrants = ["<all_urls>"] }: { browserGrants?: string[] } = {}) {
    const local: Record<string, unknown> = {};
    const session: Record<string, unknown> = {};
    const area = (store: Record<string, unknown>) => ({
        get: async (keys: string | string[]) => {
            const list = typeof keys === "string" ? [keys] : keys;
            return Object.fromEntries(list.filter((k) => k in store).map((k) => [k, store[k]]));
        },
        set: async (values: Record<string, unknown>) => { Object.assign(store, structuredClone(values)); },
        remove: async (keys: string | string[]) => { for (const k of [keys].flat()) delete store[k]; },
    });
    const context = vm.createContext({
        URL,
        setTimeout,
        clearTimeout,
        crypto,
        TextEncoder,
        btoa,
        atob,
        browser: {
            tabs: { get: async (tabId: number) => ({ id: tabId }) },
            action: { setBadgeText: async () => {}, setTitle: async () => {} },
            permissions: {
                contains: async ({ origins }: { origins: string[] }) =>
                    browserGrants.includes("<all_urls>") || origins.every((o) => browserGrants.includes(o)),
            },
            storage: { local: area(local), session: area(session) },
        },
    });
    vm.runInContext(`${extensionSource("background-state.js")}
        ${extensionSource("background-cli-grants.js")}
        globalThis.api = { handleCliGrant, setCliPin, loadGrantedOrigins, originGranted };`, context);
    return { ...context.api, local, session };
}

const PIN = "correct horse";

async function rejects(promise: Promise<unknown>, code: string) {
    await assert.rejects(promise, (err: CodedError) => {
        assert.equal(err.code, code, err.message);
        return true;
    });
}

test("allowing from the command line is off until a PIN is set", async () => {
    const t = loadCliGrants();
    await rejects(t.handleCliGrant({ action: "allow", sites: ["https://a.example/*"], pin: PIN }), "cli_grants_off");
    assert.deepEqual(t.session, {});
});

test("the right PIN allows a site until the browser restarts", async () => {
    const t = loadCliGrants();
    await t.setCliPin(PIN);
    assert.ok(!JSON.stringify(t.local).includes(PIN), "the PIN itself is never stored");
    const result = await t.handleCliGrant({ action: "allow", sites: ["https://a.example/*"], pin: PIN });
    assert.equal(result.until, "restart");
    assert.equal(t.originGranted("https://a.example"), true);
    assert.deepEqual(t.session.sessionGrants, ["https://a.example/*"]);
    assert.equal(t.local.userGrants, undefined);
    const list = await t.handleCliGrant({ action: "list" });
    assert.equal(list.enabled, true);
    assert.deepEqual(JSON.parse(JSON.stringify(list.grants)), [{ pattern: "https://a.example/*", until: "restart" }]);
});

test("--always keeps the site until it is removed", async () => {
    const t = loadCliGrants();
    await t.setCliPin(PIN);
    await t.handleCliGrant({ action: "allow", sites: ["https://a.example/*"], pin: PIN });
    await t.handleCliGrant({ action: "allow", sites: ["https://a.example/*"], always: true, pin: PIN });
    assert.deepEqual(t.local.userGrants, ["https://a.example/*"]);
    assert.deepEqual(t.session.sessionGrants, []);
    const list = await t.handleCliGrant({ action: "list" });
    assert.equal(list.grants[0].until, "removed");
});

test("five wrong PINs in a row turn command-line grants off", async () => {
    const t = loadCliGrants();
    await t.setCliPin(PIN);
    for (let i = 0; i < 4; i++) {
        await rejects(t.handleCliGrant({ action: "allow", sites: ["https://a.example/*"], pin: "guess" }), "wrong_pin");
    }
    await rejects(t.handleCliGrant({ action: "allow", sites: ["https://a.example/*"], pin: "guess" }), "cli_grants_locked");
    // Even the right PIN is refused now, until a new one is set at the computer.
    await rejects(t.handleCliGrant({ action: "allow", sites: ["https://a.example/*"], pin: PIN }), "cli_grants_off");
    assert.equal(t.originGranted("https://a.example"), false);
});

test("wrong PINs sent together are each counted", async () => {
    const t = loadCliGrants();
    await t.setCliPin(PIN);
    const tries = Array.from({ length: 5 }, () =>
        t.handleCliGrant({ action: "allow", sites: ["https://a.example/*"], pin: "guess" }).catch((e: CodedError) => e.code));
    assert.deepEqual(await Promise.all(tries), ["wrong_pin", "wrong_pin", "wrong_pin", "wrong_pin", "cli_grants_locked"]);
});

test("the right PIN starts the count of wrong ones again", async () => {
    const t = loadCliGrants();
    await t.setCliPin(PIN);
    for (let i = 0; i < 4; i++) {
        await rejects(t.handleCliGrant({ action: "allow", sites: ["https://a.example/*"], pin: "guess" }), "wrong_pin");
    }
    await t.handleCliGrant({ action: "allow", sites: ["https://a.example/*"], pin: PIN });
    await rejects(t.handleCliGrant({ action: "allow", sites: ["https://b.example/*"], pin: "guess" }), "wrong_pin");
});

test("every site and the stores can't be allowed from the command line", async () => {
    const t = loadCliGrants();
    await t.setCliPin(PIN);
    for (const pattern of ["<all_urls>", "*://*/*", "https://*/*", "https://chromewebstore.google.com/*", "a.example"]) {
        await assert.rejects(t.handleCliGrant({ action: "allow", sites: [pattern], pin: PIN }), pattern);
    }
    assert.deepEqual(t.session, {});
});

test("a site the browser hasn't opened to tabdeputy is refused, and nothing is recorded", async () => {
    // Firefox before the user turned on access to all websites.
    const t = loadCliGrants({ browserGrants: ["https://a.example/*"] });
    await t.setCliPin(PIN);
    await rejects(
        t.handleCliGrant({ action: "allow", sites: ["https://a.example/*", "https://b.example/*"], pin: PIN }),
        "browser_not_granted",
    );
    assert.deepEqual(t.session, {});
});

test("removing a site needs no PIN and removes it both ways", async () => {
    const t = loadCliGrants();
    await t.setCliPin(PIN);
    await t.handleCliGrant({ action: "allow", sites: ["https://a.example/*"], always: true, pin: PIN });
    await t.handleCliGrant({ action: "allow", sites: ["https://b.example/*"], pin: PIN });
    const result = await t.handleCliGrant({ action: "disallow", sites: ["https://a.example/*", "https://b.example/*"] });
    assert.deepEqual([...result.removed], ["https://a.example/*", "https://b.example/*"]);
    assert.equal(t.originGranted("https://a.example"), false);
    assert.equal(t.originGranted("https://b.example"), false);
});

test("a PIN shorter than six characters is refused", async () => {
    const t = loadCliGrants();
    await assert.rejects(t.setCliPin("12345"), /at least 6/);
    await t.setCliPin(null);
    assert.deepEqual(t.local, {});
});
