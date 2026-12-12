import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mjs";

// background-serve.js with an EventSource and fetch that record what they're
// asked and answer as the test says.
function loadServe({ status = 204, statusCheck = 200, refuse = false } = {}) {
    const posts = [];
    const sources = [];
    class FakeEventSource {
        constructor(url) {
            this.url = url;
            this.listeners = {};
            this.closed = false;
            sources.push(this);
        }
        addEventListener(type, listener) {
            this.listeners[type] = listener;
        }
        close() {
            this.closed = true;
        }
    }
    const fetch = async (url, init = {}) => {
        if (refuse) throw new TypeError("NetworkError when attempting to fetch resource.");
        if (url.includes("/status?")) return { ok: statusCheck === 200, status: statusCheck };
        posts.push({ url, body: init.body });
        return { ok: status < 300, status };
    };
    const timers = new Map();
    let nextTimer = 1;
    const setInterval = (callback) => {
        timers.set(nextTimer, callback);
        return nextTimer++;
    };
    const clearInterval = (id) => timers.delete(id);
    const wakes = { count: 0 };
    const browser = { runtime: { getPlatformInfo: async () => { wakes.count++; } } };
    const context = vm.createContext({ EventSource: FakeEventSource, fetch, setTimeout, setInterval, clearInterval, browser });
    vm.runInContext(`${extensionSource("background-serve.js")}
        globalThis.connect = connectToServe;`, context);
    const port = context.connect({ port: 47390, code: "AB CD" });
    const events = sources[0];
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
    return { port, events, posts, settle, timers, wakes };
}

test("opens the event stream with the pairing code", () => {
    const { events } = loadServe();
    assert.equal(events.url, "http://127.0.0.1:47390/events?code=AB%20CD");
});

test("messages wait for the session, then go out in order", async () => {
    const { port, events, posts, settle } = loadServe();
    port.postMessage({ type: "hello" });
    port.postMessage({ type: "response", id: 1 });
    await settle();
    assert.equal(posts.length, 0);
    events.listeners.session({ data: "s1" });
    port.postMessage({ type: "response", id: 2 });
    await settle();
    assert.deepEqual(posts.map((p) => JSON.parse(p.body).type), ["hello", "response", "response"]);
    assert.equal(JSON.parse(posts[2].body).id, 2);
    assert.match(posts[0].url, /\/msg\?code=AB%20CD&session=s1$/);
});

test("events reach the message listeners", () => {
    const { port, events } = loadServe();
    const got = [];
    port.onMessage.addListener((message) => got.push(message));
    events.onmessage({ data: '{"type":"hello","handle":"b1"}' });
    events.onmessage({ data: "not json" });
    assert.deepEqual(JSON.parse(JSON.stringify(got)), [{ type: "hello", handle: "b1" }]);
});

test("a refused pairing code is reported as such", async () => {
    const { port, events } = loadServe({ statusCheck: 401 });
    const why = new Promise((resolve) => port.onDisconnect.addListener((p) => resolve(p.error.message)));
    await events.onerror();
    assert.match(await why, /refused the pairing code/);
    assert.equal(events.closed, true);
});

test("a server that isn't running is reported as such", async () => {
    const { port, events } = loadServe({ refuse: true });
    const why = new Promise((resolve) => port.onDisconnect.addListener((p) => resolve(p.error.message)));
    await events.onerror();
    assert.match(await why, /isn't running/);
});

test("a refused message ends the connection", async () => {
    const { port, events, settle } = loadServe({ status: 409 });
    let why = null;
    port.onDisconnect.addListener((p) => { why = p.error.message; });
    events.listeners.session({ data: "old" });
    port.postMessage({ type: "response" });
    await settle();
    assert.match(why, /refused a message \(409\)/);
    assert.throws(() => port.postMessage({ type: "response" }), /closed/);
});

test("disconnecting from this side tells no listener", () => {
    const { port, events } = loadServe();
    let told = false;
    port.onDisconnect.addListener(() => { told = true; });
    port.disconnect();
    assert.equal(told, false);
    assert.equal(events.closed, true);
});

test("keeps Firefox's event page awake while connected, and stops when closed", () => {
    const { port, timers, wakes } = loadServe();
    assert.equal(timers.size, 1);
    for (const tick of timers.values()) tick();
    assert.equal(wakes.count, 1);
    port.disconnect();
    assert.equal(timers.size, 0);
});
