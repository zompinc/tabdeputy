import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

// The pairing code as entered, and as both sides key their proofs with it.
// Letters no hex string has, so a proof can never look like the code.
const CODE = "wx-yz";
const KEY = "WXYZ";
// As tabdeputy makes them: 128 random bits in hex.
const CHALLENGE = "c1".repeat(56);
const SESSION = "5e".repeat(16);
// Each proof names the port, after its label.
const mac = (label: string, ...parts: string[]) => createHmac("sha256", KEY).update([label, "47390", ...parts].join("|")).digest("hex");

// background-serve.js against a fake tabdeputy serve, which the test sets up as
// the real one (`genuine`), an app that took the port without knowing the
// code (`impostor`), a tabdeputy from before the handshake (`old`) or nothing
// (`absent`). Every URL the extension asks for is kept in `urls`.
type MessageEventLike = { data: string };

function loadServe({ server = "genuine", status = 204 }: { server?: string; status?: number } = {}) {
    const urls: string[] = [];
    const posts: { url: string; body?: string }[] = [];
    const sources: FakeEventSource[] = [];
    class FakeEventSource {
        declare url: string;
        declare listeners: Record<string, (event: MessageEventLike) => void>;
        declare closed: boolean;
        declare onmessage: (event: MessageEventLike) => void;
        declare onerror: () => unknown;
        constructor(url: string) {
            urls.push(url);
            this.url = url;
            this.listeners = {};
            this.closed = false;
            sources.push(this);
        }
        addEventListener(type: string, listener: (event: MessageEventLike) => void) {
            this.listeners[type] = listener;
        }
        close() {
            this.closed = true;
        }
    }
    const fetch = async (url: string, init: { body?: string } = {}) => {
        urls.push(url);
        if (server === "absent") throw new TypeError("NetworkError when attempting to fetch resource.");
        if (url.includes("/hello?")) {
            if (server === "old") return { ok: false, status: 404 };
            if (server === "older") return { ok: false, status: 401 };
            const nonce = new URL(url).searchParams.get("nonce")!;
            const proof = server === "genuine" ? mac("tabdeputy serve", nonce, CHALLENGE) : "00".repeat(32);
            return { ok: true, status: 200, json: async () => ({ challenge: CHALLENGE, proof }) };
        }
        if (url.includes("/status?")) return { ok: true, status: 200 };
        posts.push({ url, body: init.body });
        return { ok: status < 300, status };
    };
    const timers = new Map<number, () => void>();
    let nextTimer = 1;
    const setInterval = (callback: () => void) => {
        timers.set(nextTimer, callback);
        return nextTimer++;
    };
    const clearInterval = (id: number) => timers.delete(id);
    const wakes = { count: 0 };
    const browser = { runtime: { getPlatformInfo: async () => { wakes.count++; } } };
    // Web Crypto runs on another thread and can take a while on a busy
    // machine. Each call here is slowed down, so no test can depend on it
    // finishing within a fixed time, and counted, so `settle` can wait for it.
    let pending = 0;
    const subtle = new Proxy(globalThis.crypto.subtle, {
        get(target, name) {
            const value = Reflect.get(target, name);
            if (typeof value !== "function") return value;
            return async (...args: unknown[]) => {
                pending++;
                try {
                    await new Promise((resolve) => setTimeout(resolve, 30));
                    return await value.apply(target, args);
                } finally {
                    pending--;
                }
            };
        },
    });
    const crypto = { subtle, getRandomValues: (array: Uint8Array) => globalThis.crypto.getRandomValues(array) };
    const context = vm.createContext({
        EventSource: FakeEventSource, fetch, setTimeout, setInterval, clearInterval, browser,
        crypto, TextEncoder, URL,
    });
    vm.runInContext(`${extensionSource("background-serve.js")}
        globalThis.connect = connectToServe;
        globalThis.proofs = serveProofs;`, context);
    const port = context.connect({ port: 47390, code: CODE });
    let why: string | null = null;
    port.onDisconnect.addListener((p: { error?: Error }) => { why = p.error?.message ?? null; });
    /** Waits until the extension has no crypto call under way. */
    const settle = async () => {
        do await new Promise((resolve) => setTimeout(resolve, 5));
        while (pending > 0);
    };
    /** The session event a genuine server sends, or one with a wrong proof. */
    const session = (id: string, proof = mac("tabdeputy session", CHALLENGE, id)) =>
        sources[0].listeners.session({ data: JSON.stringify({ id, proof }) });
    return { proofs: context.proofs, port, sources, urls, posts, settle, session, timers, wakes, why: () => why };
}

test("proves the pairing code without ever sending it", async () => {
    const { sources, urls, settle } = loadServe();
    await settle();
    const nonce = new URL(urls[0]).searchParams.get("nonce")!;
    assert.match(nonce, /^[0-9a-f]{32}$/);
    assert.equal(sources[0].url, `http://127.0.0.1:47390/events?nonce=${nonce}&challenge=${CHALLENGE}&proof=${mac("tabdeputy add-on", CHALLENGE, nonce)}`);
    for (const url of urls) assert.doesNotMatch(url, /code|wx-?yz/i);
});

test("an app that can't prove the code gets no stream and no message", async () => {
    const { port, sources, posts, settle, why } = loadServe({ server: "impostor" });
    port.postMessage({ type: "hello" });
    await settle();
    assert.equal(sources.length, 0);
    assert.equal(posts.length, 0);
    assert.match(why()!, /doesn't know the pairing code/);
});

test("a stream whose session can't be proven is dropped", async () => {
    const { port, sources, posts, settle, session, why } = loadServe();
    const got: unknown[] = [];
    port.onMessage.addListener((message: unknown) => got.push(message));
    port.postMessage({ type: "hello" });
    await settle();
    session(SESSION, "00".repeat(32));
    await settle();
    sources[0].onmessage({ data: '{"type":"request","id":1}' });
    assert.equal(posts.length, 0);
    assert.equal(got.length, 0);
    assert.equal(sources[0].closed, true);
    assert.match(why()!, /doesn't know the pairing code/);
});

test("messages wait for the proven session, then go out in order", async () => {
    const { port, posts, settle, session } = loadServe();
    port.postMessage({ type: "hello" });
    port.postMessage({ type: "response", id: 1 });
    await settle();
    assert.equal(posts.length, 0);
    session(SESSION);
    await settle();
    port.postMessage({ type: "response", id: 2 });
    await settle();
    assert.deepEqual(posts.map((p) => JSON.parse(p.body!).type), ["hello", "response", "response"]);
    assert.equal(JSON.parse(posts[2].body!).id, 2);
    assert.equal(posts[0].url, `http://127.0.0.1:47390/msg?session=${SESSION}`);
});

test("events reach the message listeners only once the session is proven", async () => {
    const { port, sources, settle, session } = loadServe();
    const got: unknown[] = [];
    port.onMessage.addListener((message: unknown) => got.push(message));
    await settle();
    sources[0].onmessage({ data: '{"type":"early"}' });
    session(SESSION);
    await settle();
    sources[0].onmessage({ data: '{"type":"hello","handle":"b1"}' });
    sources[0].onmessage({ data: "not json" });
    assert.deepEqual(JSON.parse(JSON.stringify(got)), [{ type: "hello", handle: "b1" }]);
});

test("a tabdeputy from before the handshake is told to update", async () => {
    const { settle, why } = loadServe({ server: "old" });
    await settle();
    assert.match(why()!, /older than this add-on/);
});

test("a tabdeputy that asks for the code itself is told to update", async () => {
    const { settle, why } = loadServe({ server: "older" });
    await settle();
    assert.match(why()!, /older than this add-on/);
});

test("a server that isn't running is reported as such", async () => {
    const { settle, why } = loadServe({ server: "absent" });
    await settle();
    assert.match(why()!, /isn't running/);
});

test("a refused message ends the connection", async () => {
    const { port, settle, session, why } = loadServe({ status: 409 });
    await settle();
    session(SESSION);
    await settle();
    port.postMessage({ type: "response" });
    await settle();
    assert.match(why()!, /refused a message \(409\)/);
    assert.throws(() => port.postMessage({ type: "response" }), /closed/);
});

test("a lost stream is reported", async () => {
    const { sources, settle, session, why } = loadServe();
    await settle();
    session(SESSION);
    await settle();
    await sources[0].onerror();
    assert.match(why()!, /closed the connection/);
    assert.equal(sources[0].closed, true);
});

test("disconnecting from this side tells no listener", async () => {
    const { port, sources, settle, why } = loadServe();
    await settle();
    port.disconnect();
    assert.equal(why(), null);
    assert.equal(sources[0].closed, true);
});

test("keeps Firefox's event page awake while connected, and stops when closed", async () => {
    const { port, urls, settle, session, timers, wakes } = loadServe();
    await settle();
    session(SESSION);
    await settle();
    assert.equal(timers.size, 1);
    for (const tick of timers.values()) tick();
    assert.equal(wakes.count, 1);
    assert.equal(urls.at(-1), `http://127.0.0.1:47390/status?session=${SESSION}`);
    port.disconnect();
    assert.equal(timers.size, 0);
});

// The same vector is in src/serve.rs, so the two sides can't drift apart
// while each passes its own tests.
test("proofs match tabdeputy's", async () => {
    const { proofs } = loadServe({ server: "absent" });
    const check = await proofs("test-code", 47390);
    const vector = "c3b09b337b3f2c4c6e82b737513e7cd6cbeee1f64269f722da07d856f4416423";
    assert.equal(await check.sign("tabdeputy serve", "ab".repeat(16), "cd".repeat(56)), vector);
});
