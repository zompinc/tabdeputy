// Writes a release's notes, for the release workflow: a screenshot, a table
// of downloads by platform, how to install, and the pull requests merged
// since the previous release, grouped by kind.
//
//   node scripts/release-notes.mjs <version> <dist-dir> > notes.md
//
// It links only the files that are in <dist-dir>, so a build that stops
// shipping one leaves no dead link. It reads pull requests with `gh`
// (GH_TOKEN) and the history with `git`, so the checkout needs the tags.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const [version, dist] = process.argv.slice(2);
if (!version || !dist) {
  console.error("usage: release-notes.mjs <version> <dist-dir>");
  process.exit(2);
}
const repo = process.env.GITHUB_REPOSITORY ?? "zompinc/tabhand";
const tag = `v${version}`;
const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();

const download = (file, text) =>
  existsSync(join(dist, file))
    ? `[${text}](https://github.com/${repo}/releases/download/${tag}/${file})`
    : "";
const native = (target, ext) =>
  download(
    `tabhand-${version}-${target}.${ext}`,
    ext === "zip" ? "ZIP" : "tar.gz",
  );

// The previous release: the newest v* tag before this commit. A first
// release has none, and lists no changes.
let previous = "";
try {
  previous = run("git", [
    "describe",
    "--tags",
    "--abbrev=0",
    "--match",
    "v*",
    "HEAD^",
  ]);
} catch {}

// Squash merges end their subject with the pull request's number.
function pullRequests() {
  if (!previous) return [];
  const subjects = run("git", ["log", "--format=%s", `${previous}..HEAD`]);
  return subjects
    .split("\n")
    .map((s) => s.match(/^(.*) \(#(\d+)\)$/))
    .filter(Boolean)
    .map(([, title, number]) => {
      const pr = JSON.parse(
        run("gh", ["api", `repos/${repo}/pulls/${number}`]),
      );
      return {
        title,
        number,
        body: pr.body ?? "",
        labels: pr.labels.map((l) => l.name),
      };
    });
}

function kind({ title, body, labels }) {
  if (
    labels.includes("bug") ||
    /\b(fix(es|ed)?|close[sd]?|resolve[sd]?) #\d+/i.test(body)
  )
    return "Fixed";
  if (
    labels.includes("documentation") ||
    /^(Document|Explain|Describe)\b/.test(title)
  )
    return "Documentation";
  if (/^(Add|Support|Accept|Let|Allow)\b/.test(title)) return "Added";
  return "Changed";
}

const lines = [];
lines.push(
  `![tabhand's toolbar popup in Chrome](https://raw.githubusercontent.com/${repo}/${tag}/docs/store/popup.png)`,
  "",
  `tabhand lets an AI agent work in your own signed-in browser, on the sites you allow. [How it works](https://github.com/${repo}#readme)`,
  "",
  "## Download",
  "",
  "| | x86-64 | ARM64 |",
  "|---|---|---|",
  `| **Windows** | ${native("x86_64-pc-windows-msvc", "zip")} | |`,
  `| **macOS** | ${native("x86_64-apple-darwin", "tar.gz")} | ${native("aarch64-apple-darwin", "tar.gz")} |`,
  `| **Linux** (static, also Termux) | ${native("x86_64-unknown-linux-musl", "tar.gz")} | ${native("aarch64-unknown-linux-musl", "tar.gz")} |`,
  `| **Android** app | ${download(`tabhand-android-${version}.apk`, "APK")} (both) | |`,
  "",
  "| Browser | Extension |",
  "|---|---|",
  `| **Firefox**, desktop and Android | ${download(`tabhand-firefox-${version}.xpi`, "Signed add-on")}: updates itself from later releases |`,
  `| **Chrome, Edge, Brave** and other Chromium browsers | ${download(`tabhand-extension-${version}-chromium.zip`, "ZIP")}: unzip it into a folder of its own and load it unpacked |`,
  "",
  "## Install",
  "",
  "1. Unpack the archive for your computer and run `tabhand install`. It registers tabhand with every browser it finds.",
  "1. Install the extension for your browser, from the table above.",
  '1. Add the installed copy to your MCP client. For Claude Code on Windows: `claude mcp add --scope user tabhand -- "%LOCALAPPDATA%\\tabhand\\bin\\tabhand.exe"`.',
  '1. On a site you want agents to use, click tabhand\'s toolbar button and choose "Allow on this site".',
  "",
  `Already installed? \`tabhand update\` replaces it with this release. On Android, install the app and the Firefox add-on, then pair them as [the README](https://github.com/${repo}#firefox-for-android) describes. More detail: [Install from a release](https://github.com/${repo}#install-from-a-release).`,
  "",
);

const prs = pullRequests();
if (prs.length) {
  lines.push("## What's new", "");
  for (const group of ["Added", "Changed", "Fixed", "Documentation"]) {
    const items = prs.filter((pr) => kind(pr) === group);
    if (!items.length) continue;
    lines.push(`### ${group}`, "");
    for (const { title, number } of items)
      lines.push(`- ${title} (#${number})`);
    lines.push("");
  }
}

lines.push(
  "## Verify",
  "",
  "Every file is in `SHA256SUMS`, and carries build provenance: `gh attestation verify <file> -R " +
    repo +
    "` checks that the release workflow built it, and from which commit.",
  "",
);
if (previous)
  lines.push(
    `**Full changelog**: https://github.com/${repo}/compare/${previous}...${tag}`,
    "",
  );

process.stdout.write(lines.join("\n"));
