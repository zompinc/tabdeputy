// Previews the release notes a release of this checkout would get, without
// building it: empty stand-ins take the names of the files a release has,
// since release-notes.mjs only checks that each file is there.
//
//   pnpm run release-notes:preview [version]   # writes artifacts/release-notes.md
//
// The names follow release.yml's build matrix, extension and android jobs;
// change them together.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const version = process.argv[2] ?? "0.0.0-preview";
const files = [
  ...[
    "x86_64-pc-windows-msvc.zip",
    "x86_64-unknown-linux-musl.tar.gz",
    "aarch64-unknown-linux-musl.tar.gz",
    "aarch64-apple-darwin.tar.gz",
    "x86_64-apple-darwin.tar.gz",
  ].map((t) => `tabhand-${version}-${t}`),
  `tabhand-extension-${version}-chromium.zip`,
  `tabhand-extension-${version}-chromium-store.zip`,
  `tabhand-extension-${version}-firefox.zip`,
  `tabhand-firefox-${version}.xpi`,
  "firefox-updates.json",
  `tabhand-android-${version}.apk`,
  `tabhand-android-${version}.aab`,
  "SHA256SUMS",
];

const dist = mkdtempSync(join(tmpdir(), "tabhand-notes-"));
try {
  for (const f of files) writeFileSync(join(dist, f), "");
  const notes = execFileSync(
    process.execPath,
    [join(import.meta.dirname, "release-notes.mjs"), version, dist],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  mkdirSync("artifacts", { recursive: true });
  writeFileSync(join("artifacts", "release-notes.md"), notes);
  console.log("Wrote artifacts/release-notes.md");
} finally {
  rmSync(dist, { recursive: true, force: true });
}
