// The relay, run locally in workerd by wrangler, with real WebSockets.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import {
  Bucket,
  LIMITS,
  clientKey,
  hostToken,
  roomForToken,
  roomPath,
} from "../src/limits.ts";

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
/** Each room's host token. */
const tokens = new Map<string, string>();
/** A new room for each test, named for a host token as tabdeputy's are. */
async function newRoom(): Promise<string> {
  rooms += 1;
  const token = `token${String(rooms).padStart(18, "0")}`;
  const room = await roomForToken(token);
  tokens.set(room, token);
  return room;
}

function socketUrl(room: string, role: string): string {
  const url = new URL(`/v1/room/${room}/${role}`, base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/** An open socket, with its messages and how it closed. */
async function open(room: string, role: string, token = tokens.get(room)) {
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

/** The phone ID the host sees in front of a phone's message. */
function phoneId(message: string): string {
  return message.slice(0, message.indexOf(" "));
}

test("a room passes messages both ways, unchanged", async () => {
  const room = await newRoom();
  const host = await open(room, "host");
  const phone = await open(room, "phone");
  phone.ws.send("from the phone");
  await until(() => host.messages.length === 1);
  const id = phoneId(host.messages[0]!);
  assert.equal(host.messages[0], `${id} from the phone`);
  host.ws.send(`${id} from tabdeputy`);
  await until(() => phone.messages.length === 1);
  assert.deepEqual(phone.messages, ["from tabdeputy"]);
  host.ws.close();
  phone.ws.close();
});

test("a reply goes only to the phone it names", async () => {
  const room = await newRoom();
  const host = await open(room, "host");
  const a = await open(room, "phone");
  const b = await open(room, "phone");
  a.ws.send("a");
  b.ws.send("b");
  await until(() => host.messages.length === 2);
  const ids = Object.fromEntries(
    host.messages.map((m) => [m.slice(m.indexOf(" ") + 1), phoneId(m)]),
  );
  assert.notEqual(ids.a, ids.b);
  host.ws.send(`${ids.b} for b`);
  host.ws.send("nobody for nobody");
  host.ws.send("no-space-at-all");
  await until(() => b.messages.length === 1);
  assert.deepEqual(b.messages, ["for b"]);
  assert.deepEqual(a.messages, []);
  host.ws.close();
  a.ws.close();
  b.ws.close();
});

test("the host can drop a phone", async () => {
  const room = await newRoom();
  const host = await open(room, "host");
  const phone = await open(room, "phone");
  phone.ws.send("garbage");
  await until(() => host.messages.length === 1);
  host.ws.send(`drop ${phoneId(host.messages[0]!)}`);
  assert.equal((await phone.closed).code, 4003);
  host.ws.close();
});

test("a phone can't join a room no host has opened", async () => {
  assert.equal(await upgradeStatus(await newRoom(), "phone"), 404);
});

test("only the token a room is named for may host it", async () => {
  const room = await newRoom();
  assert.equal(await upgradeStatus(room, "host"), 401);
  // Someone with the link, as the host, before tabdeputy and after.
  assert.equal(
    await upgradeStatus(room, "host", "someone_else_someone_else"),
    403,
  );
  const host = await open(room, "host");
  assert.equal(
    await upgradeStatus(room, "host", "someone_else_someone_else"),
    403,
  );
  assert.equal(await upgradeStatus(room, "host", tokens.get(room)), 101);
  // tabdeputy coming back takes over from a connection that may be dead.
  assert.equal((await host.closed).code, 4000);
  const again = await open(room, "host");
  const phone = await open(room, "phone");
  phone.ws.send("still through");
  await until(() => again.messages.length === 1);
  assert.match(again.messages[0]!, / still through$/);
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
  const room = await newRoom();
  const host = await open(room, "host");
  const phone = await open(room, "phone");
  host.ws.send("ping");
  await until(() => host.messages.length === 1);
  assert.deepEqual(host.messages, ["pong"]);
  assert.deepEqual(phone.messages, []);
  host.ws.close();
  phone.ws.close();
});

test("a full room makes way only by dropping a phone tabdeputy never answered", async () => {
  const room = await newRoom();
  const host = await open(room, "host");
  const phones: Awaited<ReturnType<typeof open>>[] = [];
  for (let i = 0; i < LIMITS.maxPhones; i++) {
    const phone = await open(room, "phone");
    phone.ws.send(String(i));
    await until(() => host.messages.length === i + 1);
    phones.push(phone);
  }
  // tabdeputy answers all but the second.
  for (const m of host.messages) {
    if (!m.endsWith(" 1")) host.ws.send(`${phoneId(m)} ok`);
  }
  await until(() => phones.filter((p) => p.messages.length === 1).length === 3);
  // A newcomer takes the unanswered one's place.
  const newcomer = await open(room, "phone");
  assert.equal((await phones[1]!.closed).code, 4001);
  // Now every phone has been answered, or is new: the next is refused.
  newcomer.ws.send("new");
  await until(() => host.messages.length === LIMITS.maxPhones + 1);
  host.ws.send(`${phoneId(host.messages.at(-1)!)} ok`);
  await until(() => newcomer.messages.length === 1);
  assert.equal(await upgradeStatus(room, "phone"), 409);
  host.ws.close();
  for (const p of [...phones, newcomer]) p.ws.close();
});

test("a room is named for its host token", async () => {
  // As in src/tools/handoff/relay.rs, a_room_is_named_for_its_host_token.
  assert.equal(
    await roomForToken("BBBBBBBBBBBBBBBBBBBBBB"),
    "xp-0D-upMHF-cfAXB6n8zQ",
  );
});

test("clients are counted by IPv4 address or IPv6 /64", () => {
  assert.equal(clientKey("203.0.113.7"), "203.0.113.7");
  assert.equal(clientKey("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
  assert.equal(clientKey("2001:db8:1:2::9"), "2001:db8:1:2::/64");
  assert.equal(clientKey("2001:DB8::1"), "2001:db8:0:0::/64");
  assert.equal(clientKey("::1"), "0:0:0:0::/64");
});

test("only a WebSocket to a room's host or phone is served", async () => {
  assert.equal((await worker.fetch(new URL("/", base))).status, 404);
  assert.equal(
    (await worker.fetch(new URL("/v1/room/short/host", base))).status,
    404,
  );
  assert.equal(
    (await worker.fetch(new URL(`/v1/room/${await newRoom()}/host`, base)))
      .status,
    426,
  );
});

test("a message over the size limit closes the socket", async () => {
  const room = await newRoom();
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
  const room = await newRoom();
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
