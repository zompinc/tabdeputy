// Builds the copy of ask_human's page that is published for the relay: the
// page tabdeputy serves itself (src/tools/handoff.html), with the relay's
// address set and a Content-Security-Policy that lets it connect only there.
// A static host can't send headers, so the policy is a <meta> tag.
//
//   node scripts/build-handoff-page.mts <relay wss:// address> [out-dir]
//
// The page is the one part of a relayed hand-off that sees the key, so it is
// published as built here, from this repository, and nowhere else.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const [relay, out = join(root, "artifacts", "handoff-page")] =
  process.argv.slice(2);
if (!relay) {
  console.error("usage: build-handoff-page.mts <relay address> [out-dir]");
  process.exit(2);
}
const url = new URL(relay);
const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
if (url.protocol !== "wss:" && !(url.protocol === "ws:" && local)) {
  throw new Error("the relay must be wss:// (or ws:// on this computer)");
}
const origin = `${url.protocol}//${url.host}`;

let page = readFileSync(join(root, "src", "tools", "handoff.html"), "utf8");
const setting = /^ {6}const RELAY_URL = "";$/m;
if (!setting.test(page)) throw new Error('no `const RELAY_URL = "";` to set');
page = page.replace(
  setting,
  () => `      const RELAY_URL = ${JSON.stringify(origin)};`,
);
const charset = '<meta charset="utf-8" />';
if (!page.includes(charset)) throw new Error("no charset meta tag");
const policy = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  `connect-src ${origin}`,
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");
page = page.replace(
  charset,
  () =>
    `${charset}\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`,
);
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "index.html"), page);
console.log(`wrote ${join(out, "index.html")} for ${origin}`);
