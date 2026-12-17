// Previews the release notes a release of this checkout would get, without
// building it: empty stand-ins take the names of the files a release has,
// since release-notes.mts only checks that each file is there.
//
//   pnpm run release-notes:preview [version] [--html]
//
// It writes artifacts/release-notes.md. With --html it also writes
// artifacts/release-notes.html, rendered by GitHub's own markdown API
// (through `gh`) and styled like a release page, to look at in a browser.
//
// The names follow release.yml's build matrix, extension and android jobs;
// change them together.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const html = args.includes("--html");
const version = args.find((a) => !a.startsWith("--")) ?? "0.0.0-preview";
const files = [
  ...[
    "x86_64-pc-windows-msvc.zip",
    "x86_64-unknown-linux-musl.tar.gz",
    "aarch64-unknown-linux-musl.tar.gz",
    "aarch64-apple-darwin.tar.gz",
    "x86_64-apple-darwin.tar.gz",
  ].map((t) => `tabdeputy-${version}-${t}`),
  `tabdeputy-extension-${version}-chromium.zip`,
  `tabdeputy-extension-${version}-chromium-store.zip`,
  `tabdeputy-extension-${version}-firefox.zip`,
  `tabdeputy-firefox-${version}.xpi`,
  "firefox-updates.json",
  `tabdeputy-android-${version}.apk`,
  `tabdeputy-android-${version}.aab`,
  "SHA256SUMS",
];

const dist = mkdtempSync(join(tmpdir(), "tabdeputy-notes-"));
try {
  for (const f of files) writeFileSync(join(dist, f), "");
  const notes = execFileSync(
    process.execPath,
    [join(import.meta.dirname, "release-notes.mts"), version, dist],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  mkdirSync("artifacts", { recursive: true });
  writeFileSync(join("artifacts", "release-notes.md"), notes);
  console.log("Wrote artifacts/release-notes.md");
  if (html) {
    const body = execFileSync(
      "gh",
      [
        "api",
        "markdown",
        "-f",
        "mode=gfm",
        "-f",
        "context=zompinc/tabdeputy",
        "-F",
        "text=@-",
      ],
      { encoding: "utf8", input: notes },
    );
    writeFileSync(
      join("artifacts", "release-notes.html"),
      `<!DOCTYPE html>
<meta charset="utf-8">
<title>tabdeputy ${version} release notes preview</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/github-markdown-css@5/github-markdown-light.css">
<article class="markdown-body" style="max-width: 1012px; margin: 32px auto; padding: 0 16px">
${body}
</article>
`,
    );
    console.log("Wrote artifacts/release-notes.html");
  }
} finally {
  rmSync(dist, { recursive: true, force: true });
}
