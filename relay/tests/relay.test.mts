// The relay, run locally in workerd by wrangler, with real WebSockets.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { Bucket, LIMITS, roomPath } from "../src/limits.ts";

type Worker = Awaited<ReturnType<typeof unstable_startWorker>>;

let worker: Worker;
let base: URL;

before(async () => {
  worker = await unstable_startWorker({
    config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
    dev: { server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  base = await worker.url;
});

after(async () => {
  await worker?.dispose();
});

let rooms = 0;
/** A new 22-character room ID for each test. */
function newRoom(): string {
  rooms += 1;
  return `room${String(rooms).padStart(18, "0")}`;
}

function socketUrl(room: string, role: string): string {
  const url = new URL(`/v1/room/${room}/${role}`, base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/** An open socket, with its messages and how it closed. */
async function open(room: string, role: string) {
  const ws = new WebSocket(socketUrl(room, role));
  const messages: string[] = [];
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener("close", (e) =>
      resolve({ code: e.code, reason: e.reason }),
    );
  });
  ws.addEventListener("message", (e) => messages.push(String(e.data)));
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () =>
      reject(new Error(`${role} could not connect`)),
    );
  });
  return { ws, messages, closed };
}

/** The status a WebSocket request to the relay is answered with. */
async function upgradeStatus(room: string, role: string): Promise<number> {
  const response = await worker.fetch(
    new URL(`/v1/room/${room}/${role}`, base),
    {
      headers: { Upgrade: "websocket" },
    },
  );
  return response.status;
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(check(), "timed out");
}

test("a room passes messages both ways, unchanged", async () => {
  const room = newRoom();
  const host = await open(room, "host");
  const phone = await open(room, "phone");
  phone.ws.send("from the phone");
  host.ws.send("from tabdeputy");
  await until(() => host.messages.length === 1 && phone.messages.length === 1);
  assert.deepEqual(host.messages, ["from the phone"]);
  assert.deepEqual(phone.messages, ["from tabdeputy"]);
  host.ws.close();
  phone.ws.close();
});

test("a phone can't join a room no host has opened", async () => {
  assert.equal(await upgradeStatus(newRoom(), "phone"), 404);
});

test("a room has one host at a time", async () => {
  const room = newRoom();
  const host = await open(room, "host");
  assert.equal(await upgradeStatus(room, "host"), 409);
  host.ws.close();
  await host.closed;
  // A host that lost its connection may come back.
  const again = await open(room, "host");
  again.ws.close();
});

test("a phone that joins again takes over from the first", async () => {
  const room = newRoom();
  const host = await open(room, "host");
  const first = await open(room, "phone");
  const second = await open(room, "phone");
  assert.equal((await first.closed).code, 4000);
  host.ws.send("to the phone");
  await until(() => second.messages.length === 1);
  host.ws.close();
  second.ws.close();
});

test("only a WebSocket to a room's host or phone is served", async () => {
  assert.equal((await worker.fetch(new URL("/", base))).status, 404);
  assert.equal(
    (await worker.fetch(new URL("/v1/room/short/host", base))).status,
    404,
  );
  assert.equal(
    (await worker.fetch(new URL(`/v1/room/${newRoom()}/host`, base))).status,
    426,
  );
});

test("a message over the size limit closes the socket", async () => {
  const room = newRoom();
  const host = await open(room, "host");
  host.ws.send("x".repeat(LIMITS.maxMessageChars + 1));
  assert.equal((await host.closed).code, 1009);
});

test("a flood of messages closes the socket", async () => {
  const room = newRoom();
  const host = await open(room, "host");
  for (let i = 0; i < LIMITS.burstMessages + 20; i++) host.ws.send("x");
  assert.equal((await host.closed).code, 4008);
});

test("a room path names a 128-bit room and a role", () => {
  assert.deepEqual(roomPath("/v1/room/AAAAAAAAAAAAAAAAAAAAAA/host"), {
    room: "AAAAAAAAAAAAAAAAAAAAAA",
    role: "host",
  });
  assert.equal(roomPath("/v1/room/AAAAAAAAAAAAAAAAAAAAAA/admin"), null);
  assert.equal(roomPath("/v1/room/AAAAAAAAAAAAAAAAAAAAA/host"), null);
  assert.equal(roomPath("/v1/room/AAAAAAAAAAAAAAAAAAAAAA/host/x"), null);
  assert.equal(roomPath("/v1/room/AAAAAAAAAAA.AAAAAAAAAA/phone"), null);
});

test("the bucket allows a burst, then its rate", () => {
  const bucket = new Bucket(3, 2, 0);
  assert.deepEqual(
    [bucket.take(0), bucket.take(0), bucket.take(0), bucket.take(0)],
    [true, true, true, false],
  );
  assert.equal(bucket.take(500), true);
  assert.equal(bucket.take(500), false);
});
