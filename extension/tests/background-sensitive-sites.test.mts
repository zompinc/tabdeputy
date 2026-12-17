import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

type CodedError = Error & { code?: string };

// background-state.js and background-cli-grants.js, with a browser that
// grants `browserGrants` and keeps storage in plain objects.
function loadGrants({ browserGrants = ["<all_urls>"], local = {}, session = {} }: {
    browserGrants?: string[];
    local?: Record<string, unknown>;
    session?: Record<string, unknown>;
} = {}) {
    const area = (store: Record<string, unknown>) => ({
        get: async (keys: string | string[]) => {
            const list = typeof keys === "string" ? [keys] : keys;
            return Object.fromEntries(list.filter((k) => k in store).map((k) => [k, structuredClone(store[k])]));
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
        globalThis.api = { handleCliGrant, setCliPin, loadGrantedOrigins, originGranted, ensureNavigationAllowed,
            expectGrants, recordExpectedGrants, effectiveGrants, settings, permissionRequiredError };`, context);
    return { ...context.api, local, session };
}

async function rejects(promise: Promise<unknown>, code: string) {
    await assert.rejects(Promise.resolve().then(() => promise), (err: CodedError) => {
        assert.equal(err.code, code, err.message);
        return true;
    });
}

// A page of saved passwords shows them as plain text once revealed, which
// withholding password fields can't catch.
test("allowing every site doesn't open the pages that hold passwords", async () => {
    const t = loadGrants({ local: { userGrants: ["<all_urls>"] } });
    await t.loadGrantedOrigins();
    assert.equal(t.originGranted("https://example.com"), true);
    for (const origin of [
        "https://passwords.google.com",
        "https://myaccount.google.com",
        "https://my.1password.com",
        "https://team.1password.eu",
        "https://vault.bitwarden.com",
        "https://PASS.proton.me",
    ]) {
        assert.equal(t.originGranted(origin), false, origin);
    }
    // Signing in elsewhere with Google still works.
    assert.equal(t.originGranted("https://accounts.google.com"), true);
});

test("an ordinary grant of a password site, or of its whole domain, doesn't count", async () => {
    const t = loadGrants({ local: { userGrants: ["https://passwords.google.com/*", "https://*.google.com/*"] } });
    await t.loadGrantedOrigins();
    assert.equal(t.originGranted("https://passwords.google.com"), false);
    assert.equal(t.originGranted("https://mail.google.com"), true);
});

test("a password site counts once the user allows it on its own", async () => {
    const t = loadGrants({ local: { sensitiveGrants: ["https://passwords.google.com/*"] } });
    await t.loadGrantedOrigins();
    assert.equal(t.originGranted("https://passwords.google.com"), true);
    // Only that one.
    assert.equal(t.originGranted("https://myaccount.google.com"), false);
    assert.equal(t.originGranted("http://passwords.google.com"), false);
    assert.deepEqual([...(await t.effectiveGrants())], []);
});

test("a password site the browser doesn't grant stays closed", async () => {
    const t = loadGrants({ browserGrants: [], local: { sensitiveGrants: ["https://passwords.google.com/*"] } });
    await t.loadGrantedOrigins();
    assert.equal(t.originGranted("https://passwords.google.com"), false);
});

// An agent with a shell can run `tabdeputy allow`; the PIN alone must not open these.
test("the command line can't allow a password site", async () => {
    const t = loadGrants();
    await t.setCliPin("correct horse");
    await rejects(
        t.handleCliGrant({ action: "allow", sites: ["https://passwords.google.com/*"], pin: "correct horse", always: true }),
        "sensitive_site",
    );
    assert.equal(t.local.userGrants, undefined);
    assert.equal(t.session.sessionGrants, undefined);
});

test("opening any website doesn't include a password site", async () => {
    const t = loadGrants({ local: { allowNavigateAnywhere: true } });
    t.settings.allowNavigateAnywhere = true;
    await t.loadGrantedOrigins();
    t.ensureNavigationAllowed("https://unallowed.example/");
    assert.throws(() => t.ensureNavigationAllowed("https://passwords.google.com/"), (err: CodedError) => {
        assert.equal(err.code, "navigation_not_allowed");
        assert.match(err.message, /saved passwords/);
        assert.doesNotMatch(err.message, /turn on navigation/);
        return true;
    });
});

test("a password site the popup allowed is recorded as such after the popup closed", async () => {
    const t = loadGrants({ browserGrants: ["https://passwords.google.com/*"] });
    await t.expectGrants(["https://passwords.google.com/*"], true);
    await t.recordExpectedGrants();
    await t.loadGrantedOrigins();
    assert.equal(t.originGranted("https://passwords.google.com"), true);
    assert.deepEqual(t.local.sensitiveGrants, ["https://passwords.google.com/*"]);
    assert.equal(t.local.userGrants, undefined);
});

test("tabdeputy disallow takes back a password site, and allowed lists it", async () => {
    const t = loadGrants({ local: { sensitiveGrants: ["https://passwords.google.com/*"] } });
    await t.loadGrantedOrigins();
    const list = await t.handleCliGrant({ action: "list" });
    assert.ok(list.grants.some((g: { pattern: string }) => g.pattern === "https://passwords.google.com/*"));
    const result = await t.handleCliGrant({ action: "disallow", sites: ["https://passwords.google.com/*"] });
    assert.deepEqual([...result.removed], ["https://passwords.google.com/*"]);
    assert.deepEqual(t.local.sensitiveGrants, []);
    assert.equal(t.originGranted("https://passwords.google.com"), false);
});

test("a subdomain of a site with passwords needs its own grant too", async () => {
    const t = loadGrants({ local: { userGrants: ["<all_urls>"] } });
    await t.loadGrantedOrigins();
    assert.equal(t.originGranted("https://x.myaccount.google.com"), false);
});

test("the agent is told which button allows a site with passwords", async () => {
    const t = loadGrants();
    await t.loadGrantedOrigins();
    assert.match(t.permissionRequiredError("https://passwords.google.com").message, /Allow agents here anyway/);
    assert.match(t.permissionRequiredError("https://example.com").message, /Allow on this site/);
});
