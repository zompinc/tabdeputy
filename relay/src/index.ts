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
// Which phone to talk to is tabdeputy's choice, not the relay's: a room
// holds a few phone sockets, each with an ID, and passes their messages to
// the host as "<id> <message>". The host answers "<id> <message>", which goes
// to that phone only, or "drop <id>", which closes it. tabdeputy drops a
// phone whose messages don't open with the key or come from a device it
// doesn't answer, so someone with only the link's room ID can't take the
// user's place. A phone tabdeputy never answered gives way to a new one.
//
// What the relay does enforce is its own use: one host and a few phones per
// room, rooms that close after a hand-off's longest life, and caps on
// connections, message size, rate and total bytes, so it can't serve as a
// general pipe.
//
// The host proves itself with a token of its own, sent as a bearer token
// and not in the link: the room's name is derived from it (roomForToken),
// so only tabdeputy, which chose the token, can ever host the room. Whoever
// has the link can join as the phone, but never take tabdeputy's place.

import { DurableObject } from "cloudflare:workers";
import {
  Bucket,
  LIMITS,
  clientKey,
  hostToken,
  roomForToken,
  roomPath,
} from "./limits.ts";

export interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  /** Origins the phone's page may connect from, comma-separated; empty allows any. */
  PAGE_ORIGINS: string;
  /** Connections per client address and minute. */
  CONNECTS: RateLimit;
  /** Rooms opened per client address and minute. */
  OPENS: RateLimit;
  /** "true" only under `wrangler dev` (.dev.vars), where requests have no client address. */
  LOCAL_DEV?: string;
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
    // Cloudflare always sets the client's address. Without one, as under
    // `wrangler dev`, nothing is served unless that is where it runs.
    const client = request.headers.get("CF-Connecting-IP");
    if (!client && env.LOCAL_DEV !== "true") {
      return new Response("Refused.", { status: 400 });
    }
    if (
      client &&
      !(await env.CONNECTS.limit({ key: clientKey(client) })).success
    ) {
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

/** What the room remembers of a phone socket, across its sleeps. */
interface Phone {
  id: string;
  /** When it connected. */
  since: number;
  /** Whether tabdeputy has answered it. */
  answered: boolean;
}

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
    const route = roomPath(new URL(request.url).pathname);
    if (!route) return new Response("Not found.", { status: 404 });
    const role = route.role;
    const now = Date.now();
    const opened = await this.ctx.storage.get<number>("opened");
    if (opened !== undefined && now > opened + LIMITS.roomLifetimeMs) {
      return new Response("This hand-off has ended.", { status: 410 });
    }
    if (role === "host") {
      const token = hostToken(request.headers.get("Authorization"));
      if (!token) return new Response("Refused.", { status: 401 });
      if ((await roomForToken(token)) !== route.room) {
        return new Response("Refused.", { status: 403 });
      }
      if (opened === undefined) {
        const client = request.headers.get("CF-Connecting-IP");
        if (
          client &&
          !(await this.env.OPENS.limit({ key: clientKey(client) })).success
        ) {
          return new Response("Too many hand-offs.", { status: 429 });
        }
        await this.ctx.storage.put("opened", now);
        await this.ctx.storage.setAlarm(now + LIMITS.roomLifetimeMs);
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
      // A phone tabdeputy hasn't answered for a while has no key, or is
      // gone; when the room is full, the oldest of those makes way.
      let phones = this.ctx.getWebSockets("phone");
      for (const p of phones) {
        const phone = phoneOf(p);
        if (!phone.answered && now - phone.since > LIMITS.phoneAnswerMs) {
          p.close(4001, "Never answered.");
        }
      }
      phones = phones.filter((p) => p.readyState === WebSocket.OPEN);
      if (phones.length >= LIMITS.maxPhones) {
        const unanswered = phones
          .filter((p) => !phoneOf(p).answered)
          .sort((a, b) => phoneOf(a).since - phoneOf(b).since);
        if (!unanswered[0]) {
          return new Response("The hand-off is open elsewhere.", {
            status: 409,
          });
        }
        unanswered[0].close(4001, "Made way.");
      }
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [role]);
    if (role === "phone") {
      const id = btoa(
        String.fromCharCode(...crypto.getRandomValues(new Uint8Array(9))),
      )
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
      pair[1].serializeAttachment({
        id,
        since: now,
        answered: false,
      } satisfies Phone);
    }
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
    if (role === "phone") {
      const id = phoneOf(ws).id;
      for (const host of this.ctx.getWebSockets("host")) {
        host.send(`${id} ${message}`);
      }
      return;
    }
    // From the host: to one phone, or dropping one.
    const space = message.indexOf(" ");
    if (space < 0) return;
    const head = message.slice(0, space);
    const rest = message.slice(space + 1);
    const target = (id: string) =>
      this.ctx.getWebSockets("phone").find((p) => phoneOf(p).id === id);
    if (head === "drop") {
      target(rest)?.close(4003, "Refused by tabdeputy.");
      return;
    }
    const phone = target(head);
    if (!phone) return;
    const state = phoneOf(phone);
    if (!state.answered) {
      phone.serializeAttachment({ ...state, answered: true } satisfies Phone);
    }
    phone.send(rest);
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

function phoneOf(ws: WebSocket): Phone {
  return ws.deserializeAttachment() as Phone;
}
