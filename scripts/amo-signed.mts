// Fetches the Firefox add-on Mozilla already signed for a version, for the
// release workflow. Mozilla signs each version only once, so when a run
// uploaded a version but lost the signed file (a network error while
// `web-ext sign` waited, or a rerun), this gets that file instead.
//
//   node scripts/amo-signed.mts <add-on id> <version> <out-dir>
//
// Reads the API credentials from WEB_EXT_API_KEY and WEB_EXT_API_SECRET, as
// web-ext does. Exits 0 with <out-dir>/tabdeputy-<version>.xpi written, 2 if
// Mozilla has no such version, and 1 on any other failure.

import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const API = "https://addons.mozilla.org/api/v5";
// How long to wait for Mozilla to finish signing a version it has.
const WAIT_MS = 15 * 60 * 1000;

/** A version of the add-on, as Mozilla's API describes it. */
type Version = {
  version: string;
  edit_url?: string;
  file?: { status: string; url: string; hash?: string };
};

const [addon, version, outDir] = process.argv.slice(2);
const key = process.env.WEB_EXT_API_KEY ?? "";
const secret = process.env.WEB_EXT_API_SECRET ?? "";
if (!addon || !version || !outDir || !key || !secret) {
  console.error(
    "usage: WEB_EXT_API_KEY=... WEB_EXT_API_SECRET=... node scripts/amo-signed.mts <add-on id> <version> <out-dir>",
  );
  process.exit(1);
}

// A JWT signed with HMAC-SHA256, valid for a minute (Mozilla allows five).
function token() {
  const b64 = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ iss: key, jti: randomUUID(), iat, exp: iat + 60 })}`;
  const signature = createHmac("sha256", secret)
    .update(body)
    .digest("base64url");
  return `${body}.${signature}`;
}

async function get(url: string): Promise<Response> {
  const response = await fetch(url, {
    headers: { Authorization: `JWT ${token()}` },
  });
  if (!response.ok) {
    throw new Error(`${url}: HTTP ${response.status} ${await response.text()}`);
  }
  return response;
}

/** The version's record, or undefined if Mozilla has none. */
async function find(): Promise<Version | undefined> {
  let url: string | null =
    `${API}/addons/addon/${encodeURIComponent(addon)}/versions/?filter=all_with_unlisted&page_size=50`;
  while (url) {
    const response = await fetch(url, {
      headers: { Authorization: `JWT ${token()}` },
    });
    // A first version not uploaded yet: Mozilla doesn't know the add-on.
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new Error(
        `${url}: HTTP ${response.status} ${await response.text()}`,
      );
    }
    const page = (await response.json()) as {
      results: Version[];
      next: string | null;
    };
    const match = page.results.find((v) => v.version === version);
    if (match) return match;
    url = page.next;
  }
  return undefined;
}

let record = await find();
if (!record) {
  console.log(`Mozilla has no ${addon} ${version} yet.`);
  process.exit(2);
}
const deadline = Date.now() + WAIT_MS;
while (record.file?.status !== "public") {
  if (record.file?.status === "disabled") {
    console.error(
      `Mozilla refused ${addon} ${version}: see ${record.edit_url ?? "the Developer Hub"}`,
    );
    process.exit(1);
  }
  if (Date.now() > deadline) {
    console.error(
      `${addon} ${version} is still ${record.file?.status} after 15 minutes`,
    );
    process.exit(1);
  }
  console.log(`${addon} ${version} is ${record.file?.status}; waiting.`);
  await new Promise((resolve) => setTimeout(resolve, 30_000));
  record = await find();
  if (!record) {
    console.error(`Mozilla no longer lists ${addon} ${version}`);
    process.exit(1);
  }
}

const bytes = Buffer.from(await (await get(record.file.url)).arrayBuffer());
const [algorithm, expected] = String(record.file.hash ?? "").split(":");
if (algorithm === "sha256") {
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) {
    console.error(
      `downloaded file's SHA-256 ${actual} doesn't match Mozilla's ${expected}`,
    );
    process.exit(1);
  }
}
mkdirSync(outDir, { recursive: true });
const out = join(outDir, `tabdeputy-${version}.xpi`);
writeFileSync(out, bytes);
console.log(`Fetched the signed ${addon} ${version} from Mozilla: ${out}`);
