import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

function noEvent() {
    return { addListener() {}, removeListener() {}, hasListener: () => false };
}

// An allowed shop page (frame 0) that embeds a payment frame from a site the
// user never allowed (5), a blank frame the shop wrote itself (6), and a frame
// inside the payment frame (7). Messages sent to each frame are recorded.
type FakeFrame = { frameId: number; parentFrameId: number; url: string };
type UnreachableFrame = { frameId: number; origin?: string; reason: string };

function loadFrames({ allSites = false }: { allSites?: boolean } = {}) {
    const frames: FakeFrame[] = [
        { frameId: 0, parentFrameId: -1, url: "https://shop.test/cart" },
        { frameId: 5, parentFrameId: 0, url: "https://pay.test/card" },
        { frameId: 6, parentFrameId: 0, url: "about:blank" },
        { frameId: 7, parentFrameId: 5, url: "about:blank" },
        // A password vault the page embedded, and a blank frame inside it.
        { frameId: 8, parentFrameId: 0, url: "https://vault.bitwarden.com/#/vault" },
        { frameId: 9, parentFrameId: 8, url: "about:blank" },
    ];
    const sent: [string, number][] = [];
    const origins: [number, string | undefined][] = [];
    const browser = {
        runtime: { getManifest: () => ({ version: "0" }) },
        webNavigation: {
            onCommitted: noEvent(), onCompleted: noEvent(), onErrorOccurred: noEvent(), onBeforeNavigate: noEvent(),
            getAllFrames: async () => frames,
            getFrame: async ({ frameId }: { frameId: number }) => frames.find((f) => f.frameId === frameId) ?? null,
        },
        permissions: { contains: async () => true },
        storage: { local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {} } },
        tabs: {
            get: async () => ({ id: 1, url: "https://shop.test/cart", status: "complete" }),
            query: async () => [{ id: 1 }],
            sendMessage: async (_tab: number, message: { action: string; expectOrigin?: string }, { frameId }: { frameId: number }) => {
                sent.push([message.action, frameId]);
                if (message.action === "click") origins.push([frameId, message.expectOrigin]);
                if (message.action === "snapshot") return { data: { tag: "body", frame: frameId } };
                if (message.action === "find") return { data: [] };
                return { data: { ok: true, frameId } };
            },
            onUpdated: noEvent(),
            onRemoved: noEvent(),
        },
        scripting: { executeScript: async () => [] },
    };
    const context = vm.createContext({ browser, URL, setTimeout, clearTimeout, console });
    const files = ["background-config.js", "background-state.js", "background-frames.js"];
    vm.runInContext(`${files.map((f) => extensionSource(f)).join("\n")}
        grantedPatterns.push({ scheme: "https", host: "shop.test", subdomains: false });
        allSitesGranted = ${allSites};
        globalThis.api = { sendToContentScript, snapshotAcrossFrames, findAcrossFrames };`, context);
    return { api: context.api, sent, origins };
}

test("a frame from a site the user didn't allow is never asked", async () => {
    const { api, sent } = loadFrames();
    await assert.rejects(api.sendToContentScript(1, { action: "click", params: {} }, 5), { code: "frame_not_allowed" });
    await assert.rejects(api.sendToContentScript(1, { action: "read_page", params: {} }, 7), { code: "frame_not_allowed" });
    assert.deepEqual(sent.filter(([, frame]) => frame === 5 || frame === 7), []);
});

test("the top frame and blank frames it made itself are asked", async () => {
    const { api } = loadFrames();
    assert.equal((await api.sendToContentScript(1, { action: "read_page", params: {} }, 0)).frameId, 0);
    assert.equal((await api.sendToContentScript(1, { action: "read_page", params: {} }, 6)).frameId, 6);
});

test("a snapshot leaves out a frame from a site the user didn't allow, and says so", async () => {
    const { api, sent } = loadFrames();
    const root = await api.snapshotAcrossFrames(1, {});
    assert.deepEqual(sent.filter(([action]) => action === "snapshot").map(([, f]) => f).sort(), [0, 6]);
    const skipped = root.unreachableFrames.find((f: UnreachableFrame) => f.frameId === 5);
    assert.equal(skipped.origin, "https://pay.test");
    assert.equal(skipped.reason, "frame_not_allowed");
});

test("find doesn't search a frame from a site the user didn't allow", async () => {
    const { api, sent } = loadFrames();
    const { unreachable } = await api.findAcrossFrames(1, { action: "find", params: {} });
    assert.deepEqual(sent.filter(([action]) => action === "find").map(([, f]) => f).sort(), [0, 6]);
    assert.ok(unreachable.some((f: UnreachableFrame) => f.frameId === 5 && f.reason === "frame_not_allowed"));
});

test("with every site allowed, every frame is asked", async () => {
    const { api } = loadFrames({ allSites: true });
    assert.equal((await api.sendToContentScript(1, { action: "read_page", params: {} }, 5)).frameId, 5);
});

// The grant is checked, then the message is sent, and the page can navigate
// in between. Each message names the origin that was checked, so the content
// script of whatever document it lands in can refuse it.
test("each message names the origin its frame was allowed for", async () => {
    const { api, origins } = loadFrames();
    await api.sendToContentScript(1, { action: "click", params: {} }, 0);
    await api.sendToContentScript(1, { action: "click", params: {} }, 6);
    assert.deepEqual(JSON.parse(JSON.stringify(origins)), [[0, "https://shop.test"], [6, "https://shop.test"]]);
});

test("with every site allowed, a frame's message names the frame's own origin", async () => {
    const { api, origins } = loadFrames({ allSites: true });
    await api.sendToContentScript(1, { action: "click", params: {} }, 5);
    await api.sendToContentScript(1, { action: "click", params: {} }, 7);
    assert.deepEqual(JSON.parse(JSON.stringify(origins)), [[5, "https://pay.test"], [7, "https://pay.test"]]);
});

// A page the agent controls can embed a password vault; allowing every site
// must not open it (SENSITIVE_HOSTS).
test("with every site allowed, a frame from a site with passwords is still never asked", async () => {
    const { api, sent } = loadFrames({ allSites: true });
    await assert.rejects(api.sendToContentScript(1, { action: "read_page", params: {} }, 8), { code: "frame_not_allowed" });
    await assert.rejects(api.sendToContentScript(1, { action: "read_page", params: {} }, 9), { code: "frame_not_allowed" });
    const root = await api.snapshotAcrossFrames(1, {});
    assert.ok(root.unreachableFrames.some((f: UnreachableFrame) => f.frameId === 8 && f.reason === "frame_not_allowed"));
    assert.deepEqual(sent.filter(([, frame]) => frame === 8 || frame === 9), []);
});

test("with every site allowed, a frame that can't be looked up is not asked", async () => {
    const { api, sent } = loadFrames({ allSites: true });
    await assert.rejects(api.sendToContentScript(1, { action: "read_page", params: {} }, 42), { code: "frame_not_allowed" });
    assert.deepEqual(sent.filter(([, frame]) => frame === 42), []);
});
