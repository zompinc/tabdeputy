// Builds the extension for each browser family into artifacts/extension/<target>:
// the background files joined into one background.js (they are classic scripts
// sharing one global, as MCPSafari loads them), the content scripts and pages
// copied as they are, and that family's manifest, stamped with the version git
// gives (as Nerdbank.GitVersioning computes it for the Rust build: major.minor
// from version.json, then the commit height since it changed).

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readExtensionSource } from "./extension-source.mts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "extension", "src");
const git = (...args: string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

// Load order matters only while the script loads: a statement that runs then
// sees only what earlier files declared, so startup is last.
const BACKGROUND_FILES = [
  "../content/browser-shim.js",
  "../content/url-redaction.js",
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
  // A source archive has no git history (Mozilla's reviewers build from
  // one), so there the version is given.
  if (!existsSync(join(root, ".git"))) {
    const given = process.env.TABDEPUTY_VERSION;
    if (!given) {
      throw new Error(
        "not a git checkout: set TABDEPUTY_VERSION to the version to build",
      );
    }
    return given;
  }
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
type Target = "chromium" | "firefox" | "safari";

const JAVASCRIPT_FILE: Record<Target, string> = {
  chromium: "background-javascript-userscripts.js",
  firefox: "background-javascript-eval.js",
  safari: "background-javascript-eval.js",
};

function background(target: Target): string {
  const files = BACKGROUND_FILES.map((file) =>
    file === "background-javascript-*.js" ? JAVASCRIPT_FILE[target] : file,
  );
  return files
    .map((file) => {
      const body = readExtensionSource(join(src, "background", file));
      // Each file starts with "use strict"; once at the top is enough, and a
      // repeat after other statements is only an expression.
      return `// ---- ${file} ----\n${body.replace(/^"use strict";\n/, "")}`;
    })
    .join("\n");
}

const stamped = version();
const testOrigins = process.env.TABDEPUTY_TEST_ORIGINS?.split(",") ?? [];
// Sets one constant's value in the joined source. Its declaration may carry a
// type, which the stripper turned into spaces after the name.
// `empty` is `false` or `[]`.
function setConstant(
  source: string,
  name: string,
  empty: string,
  value: string,
): string {
  const declaration = new RegExp(
    `^const ${name} *= ${empty.replace(/[[\]]/g, "\\$&")};$`,
    "m",
  );
  if (!declaration.test(source)) {
    throw new Error(`no "const ${name} = ${empty};" to set`);
  }
  return source.replace(declaration, () => `const ${name} = ${value};`);
}

function joined(target: Target): string {
  let source = `"use strict";\n${background(target)}`;
  if (target === "safari") {
    source = setConstant(source, "IS_SAFARI", "false", "true");
  }
  if (testOrigins.length > 0) {
    // The test build also counts them as chosen through tabdeputy
    // (`effectiveGrants`), which an install-time grant alone is not.
    source = setConstant(
      source,
      "TEST_GRANTS",
      "[]",
      JSON.stringify(testOrigins),
    );
  }
  return source;
}
// Firefox for Android installs the Firefox build too, and reaches the host
// through `tabdeputy serve` because it has no native messaging; so does Safari,
// whose native messaging reaches only the app the extension ships in.
for (const target of ["chromium", "firefox", "safari"] as const) {
  // A test build goes to its own folder, so it is never the one loaded for use.
  const folder = testOrigins.length > 0 ? "extension-test" : "extension";
  const out = join(root, "artifacts", folder, target);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  // The scripts as JavaScript (scripts/extension-source.mts), and the pages'
  // HTML and CSS as they are.
  for (const dir of ["content", "pages"]) {
    for (const name of readdirSync(join(src, dir))) {
      if (name === "tsconfig.json") continue;
      const built = name.replace(/\.ts$/, ".js");
      writeFileSync(
        join(out, built),
        built.endsWith(".js")
          ? readExtensionSource(join(src, dir, built))
          : readFileSync(join(src, dir, name)),
      );
    }
  }
  // The PNGs only; their SVG sources stay in the repository.
  cpSync(join(src, "icons"), join(out, "icons"), {
    recursive: true,
    filter: (path) => !path.endsWith(".svg"),
  });
  writeFileSync(join(out, "background.js"), joined(target));
  const manifest = JSON.parse(
    readFileSync(join(root, "extension", `manifest.${target}.json`), "utf8"),
  );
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
