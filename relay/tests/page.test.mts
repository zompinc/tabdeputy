// The hand-off page's relay script (the <script id="relay"> block of
// src/tools/handoff.html), run as the page runs it: against the vectors
// tabdeputy's tests use, and through the relay to a stand-in for tabdeputy
// that has its own encryption, written here with Node's WebCrypto.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { unstable_startWorker } from "wrangler";
import { roomForToken } from "../src/limits.ts";

const ROOM = "AAAAAAAAAAAAAAAAAAAAAA";
const KEY = Buffer.alloc(32, 7).toString("base64url");
const NONCE = Uint8Array.from({ length: 12 }, (_, i) => i);

type Reply = {
  s: string;
  n: number;
  h?: number;
  st: number;
  ct: string;
  b: string;
};
type Cipher = {
  seal(text: string, nonce?: Uint8Array): Promise<string>;
  open(message: string): Promise<string | null>;
};
type Page = {
  RELAY_URL: string;
  parseFragment(fragment: string): { room: string; key: string } | null;
  relayCipher(room: string, key: string): Cipher;
  relayTransport(
    room: string,
    key: string,
    url: string,
    device: string,
  ): (path: string, body?: unknown) => Promise<any>;
};

/** The page's relay script, in a context with what a browser gives it. */
function loadPage(): Page {
  const html = readFileSync(
    fileURLToPath(new URL("../../src/tools/handoff.html", import.meta.url)),
    "utf8",
  );
  const script = /<script id="relay">([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(script, "the page has its relay script");
  const context = vm.createContext({
    crypto,
    TextEncoder,
    TextDecoder,
    btoa,
    atob,
    WebSocket,
    Uint8Array,
    Promise,
    setTimeout,
    clearTimeout,
    performance,
  });
  vm.runInContext(
    `${script}\nthis.page = { RELAY_URL, parseFragment, relayCipher, relayTransport };`,
    context,
  );
  return context.page as Page;
}

const page = loadPage();

/** A value from the page's context, with this context's prototypes. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

test("the page tabdeputy serves itself has no relay", () => {
  assert.equal(page.RELAY_URL, "");
});

test("the page seals what tabdeputy opens", async () => {
  const sealed = await page.relayCipher(ROOM, KEY).seal("tap", NONCE);
  // As in src/tools/handoff/relay.rs, opens_what_the_page_sealed.
  assert.equal(sealed, "AAECAwQFBgcICQoLbOCZdLLXqBf6MoXyHq-mOS9nHw");
});

test("the page opens what tabdeputy seals, and nothing else", async () => {
  const cipher = page.relayCipher(ROOM, KEY);
  // As in src/tools/handoff/relay.rs, seals_what_the_page_opens.
  const fromHost = "AAECAwQFBgcICQoLY6OGGz8zrTsC15gXeRRurT4Hc0Kk2jUKYxgO";
  assert.equal(await cipher.open(fromHost), '{"ok":true}');
  // Its own message sent back to it, another room's, and noise.
  assert.equal(await cipher.open(await cipher.seal("tap")), null);
  assert.equal(
    await page.relayCipher("BBBBBBBBBBBBBBBBBBBBBB", KEY).open(fromHost),
    null,
  );
  assert.equal(await cipher.open("not a message"), null);
});

test("a link's fragment is a room and a key", () => {
  assert.deepEqual(plain(page.parseFragment(`${ROOM}.${KEY}`)), {
    room: ROOM,
    key: KEY,
  });
  assert.equal(page.parseFragment(`${ROOM}.short`), null);
  assert.equal(page.parseFragment(`${ROOM}`), null);
  assert.equal(page.parseFragment(`${ROOM}.${KEY}x`), null);
});

// Through the relay, run locally.

let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
let relayUrl = "";

before(async () => {
  worker = await unstable_startWorker({
    config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
    // Storage of its own, gone when it stops, so test files can run at once.
    dev: {
      server: { hostname: "127.0.0.1", port: 0 },
      inspector: false,
      persist: false,
    },
  });
  const url = await worker.url;
  relayUrl = `ws://${url.host}`;
});

after(async () => {
  await worker?.dispose();
});

/** tabdeputy's side, written independently of the page. */
async function hostCrypto(room: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    Buffer.alloc(32, 7),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  const aad = (direction: string) =>
    new TextEncoder().encode(`tabdeputy-handoff/1 ${room} ${direction}`);
  return {
    async open(message: string): Promise<any> {
      const bytes = Buffer.from(message, "base64url");
      const plain = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: bytes.subarray(0, 12),
          additionalData: aad("to-host"),
        },
        key,
        bytes.subarray(12),
      );
      return JSON.parse(new TextDecoder().decode(plain));
    },
    async seal(reply: Reply): Promise<string> {
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const sealed = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: nonce, additionalData: aad("to-phone") },
        key,
        new TextEncoder().encode(JSON.stringify(reply)),
      );
      return Buffer.concat([nonce, new Uint8Array(sealed)]).toString(
        "base64url",
      );
    },
  };
}

let rooms = 0;
const tokens = new Map<string, string>();
/** A new room, named for a host token as tabdeputy's are. */
async function newRoom(): Promise<string> {
  rooms += 1;
  const token = `token${String(rooms).padStart(18, "0")}`;
  const room = await roomForToken(token);
  tokens.set(room, token);
  return room;
}

/** A stand-in tabdeputy in `room`: answers each request with `answer`. */
async function host(room: string, answer: (request: any) => Reply | Reply[]) {
  const crypto = await hostCrypto(room);
  const ws = new WebSocket(`${relayUrl}/v1/room/${room}/host`, {
    headers: { Authorization: `Bearer ${tokens.get(room)}` },
  } as unknown as string[]);
  const requests: any[] = [];
  ws.addEventListener("message", async (event) => {
    // "<phone> <message>", as the relay passes them on.
    const text = String(event.data);
    const space = text.indexOf(" ");
    if (space < 0) return;
    const phone = text.slice(0, space);
    const request = await crypto.open(text.slice(space + 1));
    requests.push(request);
    const replies = answer(request);
    for (const reply of Array.isArray(replies) ? replies : [replies]) {
      ws.send(`${phone} ${await crypto.seal(reply)}`);
    }
  });
  await new Promise((resolve) => ws.addEventListener("open", resolve));
  return { ws, requests };
}

const ok = (request: any, body: unknown): Reply => ({
  s: request.s,
  n: request.n,
  h: 5000 + request.n,
  st: 200,
  ct: "application/json",
  b: JSON.stringify(body),
});

test("requests go through the relay and come back answered", async () => {
  const room = await newRoom();
  const tab = await host(room, (r) =>
    ok(r, { path: r.p, method: r.m, body: r.b }),
  );
  const call = page.relayTransport(room, KEY, relayUrl, "device");
  assert.deepEqual(plain(await call("state")), {
    path: "state",
    method: "GET",
    body: null,
  });
  assert.deepEqual(plain(await call("input", { type: "click", x: 1, y: 2 })), {
    path: "input",
    method: "POST",
    body: { type: "click", x: 1, y: 2 },
  });
  // Numbered in order, in one session, from this device, each echoing the
  // clock of tabdeputy's latest reply.
  assert.deepEqual(
    tab.requests.map((r) => r.n),
    [1, 2],
  );
  assert.equal(new Set(tab.requests.map((r) => r.s)).size, 1);
  assert.deepEqual(
    tab.requests.map((r) => r.d),
    ["device", "device"],
  );
  assert.deepEqual(
    tab.requests.map((r) => r.h),
    [null, 5001],
  );
  tab.ws.close();
});

test("requests sent at once arrive numbered in the order they were made", async () => {
  const room = await newRoom();
  const tab = await host(room, (r) => ok(r, r.p));
  const call = page.relayTransport(room, KEY, relayUrl, "device");
  const answers = await Promise.all(["a", "b", "c", "d"].map((p) => call(p)));
  assert.deepEqual(plain(answers), ["a", "b", "c", "d"]);
  assert.deepEqual(
    tab.requests.map((r) => [r.n, r.p]),
    [
      [1, "a"],
      [2, "b"],
      [3, "c"],
      [4, "d"],
    ],
  );
  tab.ws.close();
});

test("a reply is taken once, and only for its own session", async () => {
  const room = await newRoom();
  let first: any = null;
  const tab = await host(room, (r) => {
    first ??= r;
    // Each answer comes with a repeat of the first, as a hostile relay
    // might send it, and one for another session.
    return [
      ok(first, "repeat"),
      { ...ok(r, "elsewhere"), s: "other" },
      ok(r, r.p),
    ];
  });
  const call = page.relayTransport(room, KEY, relayUrl, "device");
  assert.equal(await call("one"), "repeat");
  assert.equal(await call("two"), "two");
  assert.equal(await call("three"), "three");
  tab.ws.close();
});

test("an error status from tabdeputy is thrown with its text", async () => {
  const room = await newRoom();
  const tab = await host(room, (r) => ({
    ...ok(r, null),
    st: 400,
    ct: "text/plain",
    b: "Unknown input.",
  }));
  const call = page.relayTransport(room, KEY, relayUrl, "device");
  await assert.rejects(call("input", { type: "nonsense" }), /Unknown input/);
  tab.ws.close();
});

test("two pages each get their own answers", async () => {
  const room = await newRoom();
  const tab = await host(room, (r) => ok(r, `${r.d} ${r.p}`));
  const first = page.relayTransport(room, KEY, relayUrl, "first");
  const second = page.relayTransport(room, KEY, relayUrl, "second");
  const answers = await Promise.all([
    first("one"),
    second("two"),
    first("three"),
  ]);
  assert.deepEqual(plain(answers), ["first one", "second two", "first three"]);
  tab.ws.close();
});

test("input with no recent clock asks for one first", async () => {
  const room = await newRoom();
  const tab = await host(room, (r) => ok(r, r.p));
  const call = page.relayTransport(room, KEY, relayUrl, "device");
  assert.equal(await call("input", { type: "click", x: 1, y: 2 }), "input");
  assert.deepEqual(
    tab.requests.map((r) => [r.p, r.h]),
    [
      ["state", null],
      ["input", 5001],
    ],
  );
  tab.ws.close();
});

test("input refused as late is sent once more with a fresh clock", async () => {
  const room = await newRoom();
  let refusals = 0;
  const tab = await host(room, (r) =>
    r.p === "input" && refusals++ === 0
      ? { ...ok(r, null), st: 408, ct: "text/plain", b: "Too late." }
      : ok(r, r.p),
  );
  const call = page.relayTransport(room, KEY, relayUrl, "device");
  assert.equal(await call("input", { type: "click", x: 1, y: 2 }), "input");
  assert.deepEqual(
    tab.requests.map((r) => r.p),
    ["state", "input", "state", "input"],
  );
  tab.ws.close();
});

test("a page tabdeputy says isn't the link's device stops", async () => {
  const room = await newRoom();
  const tab = await host(room, (r) =>
    r.d === "first"
      ? ok(r, r.p)
      : {
          ...ok(r, null),
          st: 409,
          ct: "text/plain",
          b: "This link is open on another device.",
        },
  );
  const other = page.relayTransport(room, KEY, relayUrl, "other");
  await assert.rejects(other("one"), /another device/);
  const sent = tab.requests.length;
  // For good, and without asking again.
  await assert.rejects(other("two"), /another device/);
  assert.equal(tab.requests.length, sent);
  tab.ws.close();
});

test("with no tabdeputy in the room, a request fails", async () => {
  const call = page.relayTransport(await newRoom(), KEY, relayUrl, "device");
  await assert.rejects(call("state"), /refused/);
});
