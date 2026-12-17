import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { extensionSource } from "./helpers/extension-sources.mts";

// What each browser's manifest injects at load, and what the background
// injects again into a tab that has lost them (background-frames.js): the same
// files in the same order, since each file reads what the ones before it
// published, and a file one browser leaves out is an undefined function there.

const TARGETS = ["chromium", "firefox", "safari"];

type ContentScriptEntry = { js: string[]; world?: string };
type Manifest = { content_scripts: ContentScriptEntry[] };

function manifest(target: string): Manifest {
    return JSON.parse(readFileSync(new URL(`../manifest.${target}.json`, import.meta.url), "utf8"));
}

function scriptsIn(target: string, world: string): string[] {
    const entries = manifest(target).content_scripts.filter((entry) => (entry.world ?? "ISOLATED") === world);
    assert.equal(entries.length, 1, `${target}: one ${world} entry`);
    return entries[0].js;
}

// A string array literal in background-frames.js, found by the text before it.
function backgroundList(before: string): string[] {
    const source = extensionSource("background-frames.js");
    const start = source.indexOf(before);
    assert.notEqual(start, -1, `no ${before} in background-frames.js`);
    const list = source.slice(source.indexOf("[", start), source.indexOf("]", start) + 1);
    return JSON.parse(list.replace(/,\s*]$/, "]"));
}

for (const target of TARGETS) {
    test(`${target}'s manifest loads the content scripts the background re-injects`, () => {
        assert.deepEqual(scriptsIn(target, "ISOLATED"), backgroundList("const CONTENT_SCRIPT_FILES = "));
    });

    test(`${target}'s manifest loads the page-world scripts the background re-injects`, () => {
        assert.deepEqual(scriptsIn(target, "MAIN"), backgroundList("            files: [\n"));
    });
}
