import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mts";

const source = contentScriptSource();

type Reply = { data: unknown; error: unknown };
type Listener = (message: { action: string; params: object }, sender: object, sendResponse: (reply: Reply) => void) => unknown;
type Posted = { id: string; params: { id: string } };
type PageListener = (event: { source: unknown; data: object }) => void;
type Timer = { fn: (() => void) | null };

// Loads content.js with a controllable clock and a fake MAIN-world bridge so
// tests can decide which start_trace requests the interceptor answers.
function loadContent() {
    let runtimeListener: Listener;
    const messageListeners = new Set<PageListener>();
    const posted: Posted[] = [];
    const timers: Timer[] = [];

    const window = {
        addEventListener: (type: string, fn: PageListener) => {
            if (type === "message") messageListeners.add(fn);
        },
        removeEventListener: (type: string, fn: PageListener) => {
            if (type === "message") messageListeners.delete(fn);
        },
        postMessage: (message: Posted) => posted.push(message),
    };

    vm.runInNewContext(source, {
        browser: {
            runtime: {
                onMessage: { addListener: (fn: Listener) => { runtimeListener = fn; } },
            },
        },
        document: {},
        // The isolated world always has one; request ids come from it.
        crypto: globalThis.crypto,
        setTimeout: (fn: () => void) => timers.push({ fn }) - 1,
        clearTimeout: (id: number) => { if (timers[id]) timers[id].fn = null; },
        window,
    });

    return {
        call: (action: string, params: object) => new Promise<Reply>((resolve) => {
            runtimeListener!({ action, params }, {}, resolve);
        }),
        posted,
        fireNextTimer: () => {
            const timer = timers.shift();
            if (timer?.fn) timer.fn();
        },
        respond: (id: string, payload: object) => {
            for (const listener of messageListeners) {
                listener({ source: window, data: { source: "tabdeputyPage", id, ...payload } });
            }
        },
        flush: () => new Promise((resolve) => setImmediate(resolve)),
    };
}

test("start_trace retries once after an interceptor startup timeout", async () => {
    const page = loadContent();
    const result = page.call("start_trace", {});

    await page.flush();
    assert.equal(page.posted.length, 1);

    page.fireNextTimer(); // first request's 3s timeout fires unanswered
    await page.flush();
    page.fireNextTimer(); // 250ms retry delay
    await page.flush();

    assert.equal(page.posted.length, 2);
    assert.equal(page.posted[0].params.id, page.posted[1].params.id);
    page.respond(page.posted[1].id, { data: { id: page.posted[1].params.id } });

    const response = await result;
    assert.equal(response.data, page.posted[1].params.id);
    assert.equal(response.error, null);
});

test("start_trace does not retry interceptor-reported errors", async () => {
    const page = loadContent();
    const result = page.call("start_trace", {});

    await page.flush();
    assert.equal(page.posted.length, 1);
    page.respond(page.posted[0].id, { error: "Trace already running" });

    const response = await result;
    assert.equal(response.data, null);
    assert.equal(response.error, "Trace already running");
    assert.equal(page.posted.length, 1);
});

test("start_trace fails after the retry also times out", async () => {
    const page = loadContent();
    const result = page.call("start_trace", {});

    await page.flush();
    page.fireNextTimer(); // first timeout
    await page.flush();
    page.fireNextTimer(); // retry delay
    await page.flush();
    page.fireNextTimer(); // retry timeout
    await page.flush();

    const response = await result;
    assert.equal(response.data, null);
    assert.equal(response.error, "start_trace interceptor did not respond");
    assert.equal(page.posted.length, 2);
});
