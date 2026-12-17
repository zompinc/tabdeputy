// The relay, run locally in workerd by wrangler, with real WebSockets.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { Bucket, LIMITS, hostToken, roomPath } from "../src/limits.ts";

type Worker = Awaited<ReturnType<typeof unstable_startWorker>>;

let worker: Worker;
let base: URL;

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

/** The host token tabdeputy would send, the same in every test's room. */
const TOKEN = "hosttoken_hosttoken_hosttoken";

/** An open socket, with its messages and how it closed. */
async function open(room: string, role: string, token = TOKEN) {
  const ws = new WebSocket(socketUrl(room, role), {
    headers: role === "host" ? { Authorization: `Bearer ${token}` } : {},
  } as unknown as string[]);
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
async function upgradeStatus(
  room: string,
  role: string,
  token?: string,
): Promise<number> {
  const headers: Record<string, string> = { Upgrade: "websocket" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await worker.fetch(
    new URL(`/v1/room/${room}/${role}`, base),
    { headers },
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

test("only the host that opened a room may connect as its host again", async () => {
  const room = newRoom();
  assert.equal(await upgradeStatus(room, "host"), 401);
  const host = await open(room, "host");
  // Someone with the link, as the host.
  assert.equal(
    await upgradeStatus(room, "host", "someone_else_someone_else"),
    403,
  );
  assert.equal(await upgradeStatus(room, "host", TOKEN), 101);
  // tabdeputy coming back takes over from a connection that may be dead.
  assert.equal((await host.closed).code, 4000);
  const again = await open(room, "host");
  const phone = await open(room, "phone");
  phone.ws.send("still through");
  await until(() => again.messages.length === 1);
  again.ws.close();
  phone.ws.close();
});

test("a host token is 128 bits or more of base64url", () => {
  assert.equal(
    hostToken("Bearer AAAAAAAAAAAAAAAAAAAAAA"),
    "AAAAAAAAAAAAAAAAAAAAAA",
  );
  assert.equal(hostToken("Bearer short"), null);
  assert.equal(hostToken("AAAAAAAAAAAAAAAAAAAAAA"), null);
  assert.equal(hostToken(null), null);
});

test("ping is answered at once and not passed on", async () => {
  const room = newRoom();
  const host = await open(room, "host");
  const phone = await open(room, "phone");
  host.ws.send("ping");
  await until(() => host.messages.length === 1);
  assert.deepEqual(host.messages, ["pong"]);
  assert.deepEqual(phone.messages, []);
  host.ws.close();
  phone.ws.close();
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
  const phone = await open(room, "phone");
  // The phone's limit is far lower: it only sends requests.
  phone.ws.send("x".repeat(LIMITS.maxPhoneMessageChars + 1));
  assert.equal((await phone.closed).code, 1009);
  host.ws.send("x".repeat(LIMITS.maxPhoneMessageChars + 1));
  host.ws.send("x".repeat(LIMITS.maxHostMessageChars + 1));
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
