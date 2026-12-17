// The relay's rules that need no Workers runtime, so Node's tests can run
// them as they are.

export const LIMITS = {
  /** A hand-off lasts at most 60 minutes; its room a little longer. */
  roomLifetimeMs: 65 * 60 * 1000,
  /** How long an ended room is remembered, so its ID can't be reopened. */
  forgetAfterMs: 24 * 60 * 60 * 1000,
  /** A frame is a screenshot of a phone-sized view, well under this. */
  maxMessageChars: 1024 * 1024,
  /** About one frame a second plus input, with room to spare. */
  messagesPerSecond: 20,
  burstMessages: 60,
  /** About 20 KB/s for an hour is 72 MB; four times that ends the room. */
  maxRoomChars: 300 * 1024 * 1024,
} as const;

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
