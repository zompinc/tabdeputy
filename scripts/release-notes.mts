// Writes a release's notes, for the release workflow. They follow what a
// reader comes for: what changed, how to update, how to install for each
// setup, and last, every file of the release in a folded section.
//
//   node scripts/release-notes.mts <version> <dist-dir> > notes.md
//
// It links only the files that are in <dist-dir>, so a build that stops
// shipping one leaves no dead link. It reads pull requests with `gh`
// (GH_TOKEN) and the history with `git`, so the checkout needs the tags.
// For a notable release, add a sentence or two above What's new by hand.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const [version, dist] = process.argv.slice(2);
if (!version || !dist) {
  console.error("usage: release-notes.mts <version> <dist-dir>");
  process.exit(2);
}
const repo = process.env.GITHUB_REPOSITORY ?? "zompinc/tabdeputy";
const tag = `v${version}`;
const readme = (anchor: string) => `https://github.com/${repo}#${anchor}`;
const run = (cmd: string, args: string[]) =>
  execFileSync(cmd, args, { encoding: "utf8" }).trim();

const link = (file: string, text: string) =>
  existsSync(join(dist, file))
    ? `[${text}](https://github.com/${repo}/releases/download/${tag}/${file})`
    : "";
const native = (target: string, text: string) =>
  link(
    `tabdeputy-${version}-${target}.${target.includes("windows") ? "zip" : "tar.gz"}`,
    text,
  );
// Links that exist, joined; a platform with none is left out.
const some = (...links: string[]) => links.filter(Boolean).join(", ");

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

/** A merged pull request, as the notes need it. */
type PullRequest = {
  title: string;
  number: string;
  body: string;
  labels: string[];
};

// Squash merges end their subject with the pull request's number.
function pullRequests(): PullRequest[] {
  if (!previous) return [];
  const subjects = run("git", ["log", "--format=%s", `${previous}..HEAD`]);
  return subjects
    .split("\n")
    .map((s) => s.match(/^(.*) \(#(\d+)\)$/))
    .filter((m) => m !== null)
    .map(([, title, number]) => {
      const pr: { body: string | null; labels: { name: string }[] } =
        JSON.parse(run("gh", ["api", `repos/${repo}/pulls/${number}`]));
      return {
        title,
        number,
        body: pr.body ?? "",
        labels: pr.labels.map((label) => label.name),
      };
    });
}

// Labels decide first, then the title's verb, and only then a closed
// issue: a pull request that closes a feature request is still Added.
function kind({ title, body, labels }: PullRequest): string {
  if (labels.includes("bug")) return "Fixed";
  if (
    labels.includes("documentation") ||
    /^(Document|Explain|Describe)\b/.test(title)
  )
    return "Documentation";
  if (/^(Add|Support|Accept|Let|Allow)\b/.test(title)) return "Added";
  if (
    /^Fix\b/.test(title) ||
    /\b(fix(es|ed)?|close[sd]?|resolve[sd]?) #\d+/i.test(body)
  )
    return "Fixed";
  return "Changed";
}

// The release is published before Mozilla signs the add-on, so the notes link
// where it will be and say when it comes. The release workflow's
// firefox-attach job takes out exactly this text once it is there.
const XPI = `tabdeputy-firefox-${version}.xpi`;
const PENDING = existsSync(join(dist, XPI))
  ? ""
  : " (added once Mozilla has reviewed this version)";
const xpiLink = (text: string) =>
  `[${text}](https://github.com/${repo}/releases/download/${tag}/${XPI})${PENDING}`;
const xpi = xpiLink("the signed add-on");
const chromium = link(
  `tabdeputy-extension-${version}-chromium.zip`,
  "the Chromium extension",
);
const apk = link(`tabdeputy-android-${version}.apk`, "the tabdeputy app");
const desktop = [
  ["Windows", some(native("x86_64-pc-windows-msvc", "x86-64"))],
  [
    "macOS",
    some(
      native("aarch64-apple-darwin", "Apple silicon"),
      native("x86_64-apple-darwin", "Intel"),
    ),
  ],
  [
    "Linux",
    some(
      native("x86_64-unknown-linux-musl", "x86-64"),
      native("aarch64-unknown-linux-musl", "ARM64"),
    ),
  ],
]
  .filter(([, links]) => links)
  .map(([os, links]) => `${os} (${links})`)
  .join(", ");

const lines = [];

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
  "## Updating",
  "",
  "- **The program:** run `tabdeputy update`, then restart your MCP clients and browsers.",
  "- **Firefox**, desktop and Android: the add-on updates itself.",
  `- **Chrome, Edge, Brave:** unzip ${chromium || "the Chromium extension"} over the folder you load tabdeputy from, then choose Reload on tabdeputy in the browser's extensions page.`,
  `- **Android:** install ${apk || "the tabdeputy app"} over the one you have (its settings stay), then turn Run tabdeputy on again.`,
  "",
  "## New install",
  "",
  "### Desktop browser",
  "",
  `Chrome, Edge, Brave or Firefox on Windows, macOS or Linux ([more detail](${readme("install-from-a-release")})):`,
  "",
  `1. Download tabdeputy for your computer: ${desktop}. Unpack it and run \`tabdeputy install\`, which registers it with every browser it finds.`,
  `1. Add the extension: in Firefox, open ${xpi}; in a Chromium browser, unzip ${chromium || "the Chromium extension"} into a folder of its own and load it unpacked.`,
  '1. Add tabdeputy to your MCP client. For Claude Code on Windows: `claude mcp add --scope user tabdeputy -- "%LOCALAPPDATA%\\tabdeputy\\bin\\tabdeputy.exe"`.',
  `1. On a site you want agents to use, click tabdeputy's toolbar button and choose "Allow on this site".`,
  "",
  "### Firefox for Android",
  "",
  `1. Install ${apk || "the tabdeputy app"} and turn on Run tabdeputy.`,
  `1. Install ${xpi} in Firefox: Settings > About Firefox, tap the logo five times, then Settings > "Install extension from file".`,
  `1. Pair them: enter the port and pairing code the app shows in the add-on's options. [More detail](${readme("firefox-for-android")}).`,
  "",
  "### Agent on another computer",
  "",
  `Install as for a desktop browser on the browser's computer, then run \`tabdeputy serve --mcp\` there. [How](${readme("agent-on-another-computer")}).`,
  "",
);

const files = [
  ["Windows", "x86-64", native("x86_64-pc-windows-msvc", "ZIP")],
  ["macOS", "Apple silicon", native("aarch64-apple-darwin", "tar.gz")],
  ["macOS", "Intel", native("x86_64-apple-darwin", "tar.gz")],
  ["Linux, Termux", "x86-64", native("x86_64-unknown-linux-musl", "tar.gz")],
  ["Linux, Termux", "ARM64", native("aarch64-unknown-linux-musl", "tar.gz")],
  [
    "Android app",
    "ARM64, x86-64",
    link(`tabdeputy-android-${version}.apk`, "APK"),
  ],
  ["Firefox add-on", "", xpiLink("XPI")],
  [
    "Firefox extension, unsigned",
    "",
    link(`tabdeputy-extension-${version}-firefox.zip`, "ZIP"),
  ],
  [
    "Chromium extension",
    "",
    link(`tabdeputy-extension-${version}-chromium.zip`, "ZIP"),
  ],
  ["Checksums", "", link("SHA256SUMS", "SHA256SUMS")],
].filter(([, , file]) => file);

lines.push(
  "<details>",
  "<summary>All downloads</summary>",
  "",
  "| For | Processor | File |",
  "|---|---|---|",
  ...files.map((row) => `| ${row.join(" | ")} |`),
  "",
  "Each file's checksum is in `SHA256SUMS`, and each carries build provenance: `gh attestation verify <file> -R " +
    repo +
    "` checks that the release workflow built it, and from which commit.",
  "",
  "</details>",
  "",
);
if (previous)
  lines.push(
    `**Full changelog**: https://github.com/${repo}/compare/${previous}...${tag}`,
    "",
  );

process.stdout.write(lines.join("\n"));
