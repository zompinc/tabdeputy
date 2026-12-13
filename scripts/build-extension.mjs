// Builds the extension for each browser family into artifacts/extension/<target>:
// the background files joined into one background.js (they are classic scripts
// sharing one global, as MCPSafari loads them), the content scripts and pages
// copied as they are, and that family's manifest, stamped with the version git
// gives (as Nerdbank.GitVersioning computes it for the Rust build: major.minor
// from version.json, then the commit height since it changed).

import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "extension", "src");
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

// Load order matters only while the script loads: a statement that runs then
// sees only what earlier files declared, so startup is last.
const BACKGROUND_FILES = [
  "../content/browser-shim.js",
  "background-config.js",
  "background-state.js",
  "background-tabs.js",
  "background-groups.js",
  "background-navigation.js",
  "background-page.js",
  "background-frames.js",
  "background-trusted.js",
  "background-native.js",
  "background-capture.js",
  "background-cli-grants.js",
  "background-javascript-*.js",
  "background-router.js",
  "background-serve.js",
  "background-bridge.js",
  "background-startup.js",
];

function version() {
  const [major, minor] = JSON.parse(
    readFileSync(join(root, "version.json"), "utf8"),
  ).version.split(".");
  const changed = git("log", "-1", "--format=%H", "--", "version.json");
  const height = changed
    ? Number(git("rev-list", "--count", "HEAD", `^${changed}`)) + 1
    : 0;
  return `${major}.${minor ?? 0}.${height}`;
}

// javascript_tool: Firefox compiles the agent's code with `Function`, which
// the Chrome Web Store doesn't allow, so Chromium runs it through userScripts.
const JAVASCRIPT_FILE = {
  chromium: "background-javascript-userscripts.js",
  firefox: "background-javascript-eval.js",
};

function background(target) {
  const files = BACKGROUND_FILES.map((file) =>
    file === "background-javascript-*.js" ? JAVASCRIPT_FILE[target] : file,
  );
  return files
    .map((file) => {
      const body = readFileSync(join(src, "background", file), "utf8");
      // Each file starts with "use strict"; once at the top is enough, and a
      // repeat after other statements is only an expression.
      return `// ---- ${file} ----\n${body.replace(/^"use strict";\n/, "")}`;
    })
    .join("\n");
}

const stamped = version();
const testOrigins = process.env.TABHAND_TEST_ORIGINS?.split(",") ?? [];
function joined(target) {
  let source = `"use strict";\n${background(target)}`;
  if (testOrigins.length > 0) {
    // The test build also counts them as chosen through tabhand
    // (`effectiveGrants`), which an install-time grant alone is not.
    const empty = "const TEST_GRANTS = [];";
    if (!source.includes(empty)) throw new Error(`no "${empty}" to fill in`);
    source = source.replace(
      empty,
      `const TEST_GRANTS = ${JSON.stringify(testOrigins)};`,
    );
  }
  return source;
}
// Firefox for Android refuses an add-on that asks for nativeMessaging, so it
// gets its own build without it, under its own ID: it reaches the host through
// `tabhand serve` instead.
/** @param {any} manifest */
function forAndroid(manifest) {
  const gecko = manifest.browser_specific_settings.gecko;
  manifest.browser_specific_settings = {
    gecko: {
      ...gecko,
      id: "tabhand-android@zomp.com",
      update_url: gecko.update_url.replace(
        "firefox-updates.json",
        "firefox-android-updates.json",
      ),
    },
    // 142 is the first to read data_collection_permissions.
    gecko_android: { strict_min_version: "142.0" },
  };
  manifest.permissions = manifest.permissions.filter(
    (permission) => permission !== "nativeMessaging",
  );
}

// Each build: the manifest it starts from, and how it changes it.
const TARGETS = {
  chromium: { manifest: "chromium" },
  firefox: { manifest: "firefox" },
  "firefox-android": { manifest: "firefox", adjust: forAndroid },
};

for (const [target, { manifest: source, adjust }] of Object.entries(TARGETS)) {
  // A test build goes to its own folder, so it is never the one loaded for use.
  const folder = testOrigins.length > 0 ? "extension-test" : "extension";
  const out = join(root, "artifacts", folder, target);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  cpSync(join(src, "content"), out, { recursive: true });
  cpSync(join(src, "pages"), out, { recursive: true });
  // The PNGs only; their SVG sources stay in the repository.
  cpSync(join(src, "icons"), join(out, "icons"), {
    recursive: true,
    filter: (path) => !path.endsWith(".svg"),
  });
  // The background code follows the manifest: Firefox for Android runs
  // Firefox's.
  writeFileSync(join(out, "background.js"), joined(source));
  const manifest = JSON.parse(
    readFileSync(join(root, "extension", `manifest.${source}.json`), "utf8"),
  );
  adjust?.(manifest);
  manifest.version = stamped;
  // For automated tests only: origins granted at install, so a test browser
  // needs no click in the popup. Never set for a build anyone installs.
  if (testOrigins.length > 0) {
    manifest.host_permissions = testOrigins;
    manifest.name += " (test build)";
  }
  writeFileSync(
    join(out, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
  console.log(`${target}: ${out} (version ${stamped})`);
}
