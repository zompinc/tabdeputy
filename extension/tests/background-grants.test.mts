import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

// background-state.js with a browser that grants `browserGrants` and a stored
// record of what the user chose through tabdeputy's pages.
type Badges = Record<number, string | null>;
type TabUrls = Record<number, string>;
type ExpectedGrants = Record<string, number>;

function loadState({ browserGrants, chosen, session = {}, tabUrls = {}, badges = {} }: {
    browserGrants: string[];
    chosen: string[] | undefined;
    session?: ExpectedGrants;
    tabUrls?: TabUrls;
    badges?: Badges;
}) {
    const context = vm.createContext({
        URL,
        setTimeout,
        clearTimeout,
        browser: {
            tabs: { get: async (tabId: number) => ({ id: tabId, url: tabUrls[tabId] }) },
            action: {
                setBadgeText: async ({ tabId, text }: { tabId: number; text: string | null }) => { badges[tabId] = text; },
                setTitle: async () => {},
            },
            permissions: {
                contains: async ({ origins }: { origins: string[] }) => origins.every((o) => browserGrants.includes(o)),
                getAll: async () => ({ origins: browserGrants }),
            },
            storage: {
                local: {
                    get: async () => (chosen === undefined ? {} : { userGrants: chosen }),
                    set: async (values: { userGrants: string[] }) => { chosen = values.userGrants; },
                },
                session: {
                    get: async () => ({ expectedGrants: session }),
                    set: async (values: { expectedGrants: ExpectedGrants }) => { session = values.expectedGrants; },
                },
            },
        },
    });
    vm.runInContext(`${extensionSource("background-state.js")}
        globalThis.api = { loadGrantedOrigins, originGranted, effectiveGrants, expectGrants, recordExpectedGrants, allSites: () => allSitesGranted, markAwaitingAccess, clearAwaitingGranted, forgetExpectedGrants };`, context);
    return context.api;
}

test("a browser grant the user never made through tabdeputy allows nothing", async () => {
    // Firefox turned "Access your data for all websites" on by itself.
    const api = loadState({ browserGrants: ["<all_urls>", "https://a.example/*"], chosen: undefined });
    await api.loadGrantedOrigins();
    assert.equal(api.allSites(), false);
    assert.equal(api.originGranted("https://a.example"), false);
});

test("a site counts when chosen through tabdeputy and granted by the browser", async () => {
    const api = loadState({
        browserGrants: ["<all_urls>", "https://a.example/*"],
        chosen: ["https://a.example/*", "https://b.example/*"],
    });
    await api.loadGrantedOrigins();
    assert.equal(api.originGranted("https://a.example"), true);
    // Chosen, but the user since took it back in the browser.
    assert.equal(api.originGranted("https://b.example"), false);
    assert.deepEqual([...(await api.effectiveGrants())], ["https://a.example/*"]);
});

test("every site counts only when the user chose every site", async () => {
    const api = loadState({ browserGrants: ["<all_urls>"], chosen: ["<all_urls>"] });
    await api.loadGrantedOrigins();
    assert.equal(api.allSites(), true);
    assert.equal(api.originGranted("https://anything.example"), true);
});

test("a grant the popup asked for is recorded after the popup closed", async () => {
    // Chrome closed the popup when its prompt opened; the browser then granted.
    const api = loadState({ browserGrants: [], chosen: [] });
    await api.expectGrants(["https://a.example/*", "https://b.example/*"]);
    // old.example was expected too long ago to count, though the browser holds it.
    const browserGrants = ["https://a.example/*", "https://old.example/*"];
    const later = loadState({
        browserGrants,
        chosen: [],
        session: { "https://a.example/*": Date.now() + 60_000, "https://old.example/*": Date.now() - 1 },
    });
    await later.recordExpectedGrants();
    await later.loadGrantedOrigins();
    assert.equal(later.originGranted("https://a.example"), true);
    assert.equal(later.originGranted("https://old.example"), false);
});

test("a tab refused before its URL could be read stops waiting once its site is granted", async () => {
    // Without the site's permission Chrome hides the tab's URL, so the refusal
    // could not say which origin the tab was waiting for.
    const badges: Badges = {};
    const tabUrls: TabUrls = {};
    const browserGrants: string[] = [];
    const chosen: string[] = [];
    const api = loadState({ browserGrants, chosen, tabUrls, badges });
    await api.loadGrantedOrigins();
    api.markAwaitingAccess(5, null);
    assert.equal(badges[5], "!");

    browserGrants.push("https://a.example/*");
    chosen.push("https://a.example/*");
    tabUrls[5] = "https://a.example/page";
    await api.loadGrantedOrigins();
    await api.clearAwaitingGranted();
    // null, not "": an empty per-tab text would hide the browser-wide "off"
    // badge on this tab from then on.
    assert.equal(badges[5], null);
});

test("a site the user stopped allowing is not brought back by a grant still expected for it", async () => {
    // Chrome keeps granting every site a content script runs on, so revoking
    // cannot take the browser's grant away; only tabdeputy's record changes.
    const browserGrants = ["https://a.example/*", "https://b.example/*"];
    const chosen = ["https://a.example/*"];
    const session = { "https://a.example/*": Date.now() + 60_000 };
    const api = loadState({ browserGrants, chosen, session });
    // The user stops allowing a.example, then allows b.example.
    chosen.length = 0;
    await api.forgetExpectedGrants(["https://a.example/*"]);
    await api.recordExpectedGrants();
    await api.loadGrantedOrigins();
    assert.equal(api.originGranted("https://a.example"), false);
});
