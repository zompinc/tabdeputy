// The relay's rules that need no Workers runtime, so Node's tests can run
// them as they are.

export const LIMITS = {
  /** A hand-off lasts at most 60 minutes; its room a little longer. */
  roomLifetimeMs: 65 * 60 * 1000,
  /** How long an ended room is remembered, so its ID can't be reopened. */
  forgetAfterMs: 24 * 60 * 60 * 1000,
  /** A frame is a screenshot of a phone-sized view, well under this. */
  maxHostMessageChars: 1024 * 1024,
  /** The phone sends requests: at most a field's text to type. */
  maxPhoneMessageChars: 64 * 1024,
  /** About one frame a second plus input, with room to spare. */
  messagesPerSecond: 20,
  burstMessages: 60,
  /** About 20 KB/s for an hour is 72 MB; four times that ends the room. */
  maxRoomChars: 300 * 1024 * 1024,
  /** How often the room's total is saved, so a sleep can't reset it. */
  bytesSaveStep: 64 * 1024,
  /** Phones a room holds at once: the user's, and a reload or two. */
  maxPhones: 4,
  /** How long a phone may wait for tabdeputy's first answer and keep its place. */
  phoneAnswerMs: 10 * 1000,
} as const;

/** The host's token from `Authorization: Bearer <token>`: 128 bits or more. */
export function hostToken(header: string | null): string | null {
  const match = /^Bearer ([A-Za-z0-9_-]{22,128})$/.exec(header ?? "");
  return match ? match[1]! : null;
}

/** `/v1/room/<room>/<role>`, with a 128-bit room ID in base64url. */
export function roomPath(
  path: string,
): { room: string; role: "host" | "phone" } | null {
  const match = /^\/v1\/room\/([A-Za-z0-9_-]{22})\/(host|phone)$/.exec(path);
  if (!match) return null;
  return { room: match[1]!, role: match[2] as "host" | "phone" };
}

/** A token bucket: `burst` messages at once, refilled at `perSecond`. */
export class Bucket {
  private tokens: number;
  private last: number;
  private readonly burst: number;
  private readonly perSecond: number;

  constructor(burst: number, perSecond: number, now: number) {
    this.burst = burst;
    this.perSecond = perSecond;
    this.tokens = burst;
    this.last = now;
  }

  take(now: number): boolean {
    this.tokens = Math.min(
      this.burst,
      this.tokens + ((now - this.last) / 1000) * this.perSecond,
    );
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/**
 * The room a host token opens: the first 128 bits of its SHA-256, in
 * base64url. The room's name proves who may host it, so there is no race to
 * be its first host: only tabdeputy, which chose the token, can.
 */
export async function roomForToken(token: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
  );
  return btoa(String.fromCharCode(...digest.subarray(0, 16)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * What the rate limits count a client by: its IPv4 address, or its IPv6
 * address's /64, which one subscriber usually has all of.
 */
export function clientKey(address: string): string {
  if (!address.includes(":")) return address;
  const [head = "", tail = ""] = address.toLowerCase().split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = address.includes("::")
    ? [...front, ...Array(8 - front.length - back.length).fill("0"), ...back]
    : front;
  return (
    groups
      .slice(0, 4)
      .map((g) => g.replace(/^0+(?=.)/, ""))
      .join(":") + "::/64"
  );
}
