// The hand-off relay. tabdeputy's ask_human hands a tab to the user; when the
// user's phone can't reach the computer directly, both connect out to this
// relay instead: tabdeputy as a room's host, the phone's page as its phone.
// The room passes each message from one to the other unchanged.
//
// The relay never sees what the hand-off carries: every message is encrypted
// end to end with a key that only the link's #fragment holds, which browsers
// don't send to servers. A room is a Durable Object named by the room ID, a
// random 128-bit name tabdeputy chose; knowing it lets one connect, but not
// read or write anything the other side accepts.
//
// What the relay does enforce is its own use: one host and one phone per
// room, rooms that close after a hand-off's longest life, and caps on
// connections, message size, rate and total bytes, so it can't serve as a
// general pipe.
//
// The host proves itself with a token of its own, sent as a bearer token
// and not in the link: the first host to open a room sets it, and only that
// token reopens the room. So whoever has the link can join as the phone,
// but can't take tabdeputy's place after a dropped connection.

import { DurableObject } from "cloudflare:workers";
import { Bucket, LIMITS, hostToken, roomPath } from "./limits.ts";

export interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  /** Origins the phone's page may connect from, comma-separated; empty allows any. */
  PAGE_ORIGINS: string;
  /** Connections per client address and minute. */
  CONNECTS: RateLimit;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const route = roomPath(new URL(request.url).pathname);
    if (!route) return new Response("Not found.", { status: 404 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket.", { status: 426 });
    }
    if (route.role === "phone" && !originAllowed(request, env)) {
      return new Response("Refused.", { status: 403 });
    }
    // Cloudflare always sets the client's address; only `wrangler dev`
    // doesn't, where there is no one to limit.
    const client = request.headers.get("CF-Connecting-IP");
    if (client && !(await env.CONNECTS.limit({ key: client })).success) {
      return new Response("Too many connections.", { status: 429 });
    }
    const room = env.ROOMS.get(env.ROOMS.idFromName(route.room));
    return room.fetch(request);
  },
} satisfies ExportedHandler<Env>;

/** Only the published page may join as a phone, where origins are set. */
function originAllowed(request: Request, env: Env): boolean {
  const allowed = env.PAGE_ORIGINS.split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  return (
    allowed.length === 0 ||
    allowed.includes(request.headers.get("Origin") ?? "")
  );
}

type Role = "host" | "phone";

/** One hand-off: a host (tabdeputy) and the phone it was handed to. */
export class Room extends DurableObject<Env> {
  // Per socket, kept in memory: a room that sleeps between messages starts
  // its buckets full again, which only ever loosens the cap for a moment.
  private buckets = new Map<WebSocket, Bucket>();
  // The room's total, kept in storage at each step, so sleeping doesn't
  // reset it.
  private bytes = 0;
  private savedBytes = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered by the runtime, without waking the room: the host's sign that
    // the connection is still alive.
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
    void ctx.blockConcurrencyWhile(async () => {
      this.bytes = (await ctx.storage.get<number>("bytes")) ?? 0;
      this.savedBytes = this.bytes;
    });
  }

  async fetch(request: Request): Promise<Response> {
    const role = roomPath(new URL(request.url).pathname)?.role;
    if (!role) return new Response("Not found.", { status: 404 });
    const now = Date.now();
    const opened = await this.ctx.storage.get<number>("opened");
    if (opened !== undefined && now > opened + LIMITS.roomLifetimeMs) {
      return new Response("This hand-off has ended.", { status: 410 });
    }
    if (role === "host") {
      const token = hostToken(request.headers.get("Authorization"));
      if (!token) return new Response("Refused.", { status: 401 });
      const hash = await sha256(token);
      if (opened === undefined) {
        await this.ctx.storage.put({ opened: now, host: hash });
        await this.ctx.storage.setAlarm(now + LIMITS.roomLifetimeMs);
      } else if ((await this.ctx.storage.get<string>("host")) !== hash) {
        return new Response("Refused.", { status: 403 });
      }
      // tabdeputy reconnecting: its new connection replaces one that may not
      // have closed cleanly.
      for (const old of this.ctx.getWebSockets("host")) {
        old.close(4000, "Opened elsewhere.");
      }
    } else {
      if (opened === undefined || this.ctx.getWebSockets("host").length === 0) {
        return new Response("No such hand-off is open.", { status: 404 });
      }
      // One phone: a page loaded again takes over from the old one.
      for (const old of this.ctx.getWebSockets("phone")) {
        old.close(4000, "Opened elsewhere.");
      }
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [role]);
    const client = pair[0];
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    const role = this.roleOf(ws);
    const limit =
      role === "host"
        ? LIMITS.maxHostMessageChars
        : LIMITS.maxPhoneMessageChars;
    if (typeof message !== "string" || message.length > limit) {
      ws.close(1009, "Too big.");
      return;
    }
    let bucket = this.buckets.get(ws);
    if (!bucket) {
      bucket = new Bucket(
        LIMITS.burstMessages,
        LIMITS.messagesPerSecond,
        Date.now(),
      );
      this.buckets.set(ws, bucket);
    }
    if (!bucket.take(Date.now())) {
      ws.close(4008, "Too many messages.");
      return;
    }
    this.bytes += message.length;
    if (this.bytes > LIMITS.maxRoomChars) {
      this.closeAll(4009, "This hand-off has sent too much.");
      return;
    }
    if (this.bytes - this.savedBytes >= LIMITS.bytesSaveStep) {
      this.savedBytes = this.bytes;
      await this.ctx.storage.put("bytes", this.bytes);
    }
    const peer: Role = role === "host" ? "phone" : "host";
    for (const other of this.ctx.getWebSockets(peer)) other.send(message);
  }

  // Completes the closing handshake the other end started.
  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    this.buckets.delete(ws);
    try {
      ws.close(code === 1005 ? 1000 : code, "Closed.");
    } catch {
      // Already closed.
    }
  }

  // At the end of the room's life its sockets close; a day later its record
  // goes too. Until then a late reconnect hears the hand-off has ended.
  async alarm(): Promise<void> {
    const opened = (await this.ctx.storage.get<number>("opened")) ?? 0;
    if (Date.now() < opened + LIMITS.roomLifetimeMs + LIMITS.forgetAfterMs) {
      this.closeAll(4010, "This hand-off has ended.");
      await this.ctx.storage.setAlarm(
        opened + LIMITS.roomLifetimeMs + LIMITS.forgetAfterMs,
      );
    } else {
      await this.ctx.storage.deleteAll();
    }
  }

  private roleOf(ws: WebSocket): Role {
    return this.ctx.getTags(ws).includes("host") ? "host" : "phone";
  }

  private closeAll(code: number, reason: string): void {
    for (const ws of this.ctx.getWebSockets()) ws.close(code, reason);
  }
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}
