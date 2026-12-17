import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

function noEvent() {
    return { addListener() {}, removeListener() {}, hasListener: () => false };
}

// One tab and a `tabs.onUpdated` the test drives. `onUpdate` runs when
// `tabs.update` is called, with `emit` to send the events a browser would.
type FakeTab = { id: number; windowId: number; active: boolean; url: string; title: string; status: string };
type ChangeInfo = { status?: string; url?: string };
type UpdatedListener = (tabId: number, changeInfo: ChangeInfo, tab: FakeTab) => void;
type Emit = (changeInfo: ChangeInfo, state?: Partial<FakeTab>) => void;

function loadNavigation({ url, onUpdate, granted = true, agentTab = false, calls = [] }: {
    url: string;
    onUpdate: (emit: Emit) => void;
    granted?: boolean;
    agentTab?: boolean;
    calls?: string[];
}) {
    const listeners = new Set<UpdatedListener>();
    const tab: FakeTab = { id: 7, windowId: 3, active: true, url, title: "", status: "complete" };
    const emit: Emit = (changeInfo, state = {}) => {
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
            update: async () => { calls.push("update"); onUpdate(emit); },
            reload: async () => { calls.push("reload"); onUpdate(emit); },
            onUpdated: { addListener: (l: UpdatedListener) => listeners.add(l), removeListener: (l: UpdatedListener) => listeners.delete(l), hasListener: () => false },
            onRemoved: noEvent(),
        },
    };
    const context = vm.createContext({ browser, URL, setTimeout, clearTimeout, console, crypto, navigator: { platform: "Win32" } });
    const files = ["background-config.js", "background-state.js", "url-redaction.js", "background-tabs.js", "background-navigation.js"];
    vm.runInContext(`${files.map((f) => extensionSource(f)).join("\n")}
        allSitesGranted = ${granted};
        grantedPatterns.push(parsePattern("https://granted.example/*"));
        if (${agentTab}) agentTabs.set(7, null);
        globalThis.api = { handleNavigate };`, context);
    return (params: Record<string, unknown>) => context.api.handleNavigate({ tabId: 7, ...params });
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

// A tab the user opened, on a site they never allowed, holds whatever they
// were doing there. An agent may not reload it or send it elsewhere: that
// throws away unsaved work the agent was never let near.
for (const action of ["goto", "reload"]) {
    test(`${action} refuses a user's tab on a site they haven't allowed, untouched`, async () => {
        const calls: string[] = [];
        const navigate = loadNavigation({ url: "https://mail.example/draft", granted: false, calls, onUpdate() {} });
        await assert.rejects(
            navigate({ action, url: "https://granted.example/" }),
            (err: Error & { code?: string }) => err.code === "permission_required",
        );
        assert.deepEqual(calls, []);
    });
}

// An agent's own tab can still be moved on from a site that isn't allowed:
// a redirect can land it there, and navigating away is how it gets back.
test("an agent's tab on a site that isn't allowed can still be sent to an allowed one", async () => {
    const calls: string[] = [];
    const navigate = loadNavigation({
        url: "https://elsewhere.example/",
        granted: false,
        agentTab: true,
        calls,
        onUpdate(emit) {
            setTimeout(() => emit({ status: "loading" }, { status: "loading" }), 5);
            setTimeout(() => emit({ url: "https://granted.example/" }, { url: "https://granted.example/" }), 10);
            setTimeout(() => emit({ status: "complete" }, { status: "complete" }), 20);
        },
    });
    assert.match(await navigate({ url: "https://granted.example/" }), /^Navigated to https:\/\/granted\.example\//);
    assert.deepEqual(calls, ["update"]);
});
