import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

function noEvent() {
    return { addListener() {}, removeListener() {}, hasListener: () => false };
}

// The background's tab and group code with a small fake browser: tabs in one
// window, tab groups when `groups` is set, and two connected servers.
type FakeTab = { id: number; windowId: number; url: string; title: string; index: number; status?: string };
type FakeGroup = { id: number; windowId: number; title: string; tabIds: number[]; color?: string };
type FakeServer = { id: number; name?: string; folder?: string };
type ListedTab = { id: number; openedBy?: string };
type CodedError = Error & { code?: string };

function loadBackground({ groups = true, servers = [{ id: 1, name: "alpha" }, { id: 2, folder: "C:/work/beta" }] }: { groups?: boolean; servers?: FakeServer[] } = {}) {
    const tabs = new Map<number, FakeTab>([[1, { id: 1, windowId: 9, url: "https://user.example/", title: "Mine", index: 0 }]]);
    const tabGroups: FakeGroup[] = [];
    let nextTab = 100;
    const browser = {
        runtime: { getManifest: () => ({ version: "0" }) },
        webNavigation: { onCommitted: noEvent(), onCompleted: noEvent(), onErrorOccurred: noEvent(), onBeforeNavigate: noEvent() },
        permissions: { contains: async () => true },
        storage: { local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {} } },
        tabs: {
            get: async (id: number) => {
                if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`);
                return tabs.get(id);
            },
            query: async () => [...tabs.values()],
            create: async ({ url }: { url?: string }) => {
                const tab = { id: nextTab++, windowId: 9, url: url ?? "about:blank", title: "", index: tabs.size, status: "complete" };
                tabs.set(tab.id, tab);
                return tab;
            },
            remove: async (id: number) => { tabs.delete(id); },
            update: async (id: number, props: Partial<FakeTab>) => Object.assign(tabs.get(id)!, props),
            onUpdated: noEvent(),
            onRemoved: noEvent(),
            ...(groups ? {
                group: async ({ groupId, tabIds, createProperties }: { groupId?: number; tabIds: number[]; createProperties: { windowId: number } }) => {
                    let group = tabGroups.find((g) => g.id === groupId);
                    if (!group) {
                        group = { id: tabGroups.length + 50, windowId: createProperties.windowId, title: "", tabIds: [] };
                        tabGroups.push(group);
                    }
                    group.tabIds.push(...tabIds);
                    return group.id;
                },
            } : {}),
        },
        ...(groups ? {
            tabGroups: {
                query: async ({ windowId, title }: { windowId: number; title: string }) => tabGroups.filter((g) => g.windowId === windowId && g.title === title),
                update: async (id: number, props: Partial<FakeGroup>) => Object.assign(tabGroups.find((g) => g.id === id)!, props),
            },
        } : {}),
    };
    const context = vm.createContext({ browser, URL, setTimeout, clearTimeout, console });
    const files = ["background-config.js", "background-state.js", "url-redaction.js", "background-tabs.js", "background-navigation.js", "background-groups.js"];
    vm.runInContext(`${files.map((f) => extensionSource(f)).join("\n")}
        const hostSession = "s";
        const hostState = { servers: ${JSON.stringify(servers)} };
        function serverKey(server) { return hostSession + ":" + server; }
        ${extensionSource("background-bridge.js").match(/function connectedServerLabel[\s\S]*?\n}\n/)![0]}
        allSitesGranted = true;
        globalThis.api = { handleTabsCreate, handleTabsClose, handleTabsQuery, handleSelectTab, hostState };`, context);
    return { api: context.api, tabGroups };
}

const ALPHA = "s:1";
const BETA = "s:2";

test("a listing says which tabs this agent opened and which another did", async () => {
    const { api } = loadBackground();
    const mine = await api.handleTabsCreate({}, ALPHA);
    const theirs = await api.handleTabsCreate({}, BETA);
    const listed = new Map((await api.handleTabsQuery(ALPHA)).map((t: ListedTab) => [t.id, t.openedBy]));
    assert.equal(listed.get(1), undefined, "the user's tab is no agent's");
    assert.equal(listed.get(mine.id), "you");
    assert.equal(listed.get(theirs.id), "another agent (beta)");
});

test("close_tab refuses a connected agent's tab and takes a departed one's", async () => {
    const { api } = loadBackground();
    const theirs = await api.handleTabsCreate({}, BETA);
    await assert.rejects(api.handleTabsClose({ tabId: theirs.id }, ALPHA), (err: CodedError) => {
        assert.equal(err.code, "tab_not_owned");
        assert.match(err.message, /another agent \(beta\)/);
        return true;
    });
    await assert.rejects(api.handleTabsClose({ tabId: 1 }, ALPHA), /wasn't opened with tabs_create/);

    api.hostState.servers = api.hostState.servers.filter((s: FakeServer) => s.id !== 2);
    const listed = (await api.handleTabsQuery(ALPHA)).find((t: ListedTab) => t.id === theirs.id);
    assert.equal(listed.openedBy, "an agent that has disconnected");
    assert.match(await api.handleTabsClose({ tabId: theirs.id }, ALPHA), /Closed tab/);
});

test("each agent's tabs share one group named after it", async () => {
    const { api, tabGroups } = loadBackground();
    const a1 = await api.handleTabsCreate({}, ALPHA);
    const a2 = await api.handleTabsCreate({}, ALPHA);
    const b1 = await api.handleTabsCreate({}, BETA);
    assert.deepEqual(tabGroups.map((g) => [g.title, g.tabIds]), [["alpha", [a1.id, a2.id]], ["beta", [b1.id]]]);
    assert.ok(tabGroups.every((g) => typeof g.color === "string"));
});

test("without the tab group API, tabs open ungrouped", async () => {
    const { api, tabGroups } = loadBackground({ groups: false });
    const tab = await api.handleTabsCreate({}, ALPHA);
    assert.ok(Number.isInteger(tab.id));
    assert.equal(tabGroups.length, 0);
});

// The fake browser has no windows API, like Firefox for Android.
test("without the windows API, select_tab brings the tab forward", async () => {
    const { api } = loadBackground();
    const tab = await api.handleTabsCreate({}, ALPHA);
    await api.handleSelectTab({ tabId: tab.id }, ALPHA);
});

test("without the windows API, a new window is refused with a reason", async () => {
    const { api } = loadBackground();
    await assert.rejects(api.handleTabsCreate({ newWindow: true }, ALPHA), (error: CodedError) => {
        assert.equal(error.code, "invalid_input");
        assert.match(error.message, /window/);
        return true;
    });
});
