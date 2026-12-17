import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

// Chrome refuses `debugger` as an optional permission: it drops it from
// optional_permissions and rejects a request for it. So the Chromium build
// asks for it at install, and tabdeputy's own options switch decides whether
// it is used.

test("the Chromium build asks for the debugger at install", () => {
    const manifest = JSON.parse(readFileSync(new URL("../manifest.chromium.json", import.meta.url), "utf8"));
    assert.ok(manifest.permissions.includes("debugger"));
    assert.ok(!(manifest.optional_permissions ?? []).includes("debugger"));
});

function loadTrusted({ allowTrustedInput, hasDebugger = true }) {
    const browser = {
        runtime: { getManifest: () => ({ permissions: ["debugger"] }) },
        // What Chrome answers for a permission it dropped.
        permissions: { contains: async () => false },
        tabs: { onUpdated: { addListener() {} }, onRemoved: { addListener() {} } },
        storage: { onChanged: { addListener() {} } },
    };
    if (hasDebugger) browser.debugger = { onDetach: { addListener() {} }, onEvent: { addListener() {} } };
    const context = vm.createContext({
        browser,
        navigator: { platform: "" },
        captures: new Map(),
        settings: { allowTrustedInput },
    });
    vm.runInContext(`${extensionSource("background-trusted.js")}
        globalThis.api = { debuggerPermitted };`, context);
    return context.api;
}

test("trusted input follows tabdeputy's switch", async () => {
    assert.equal(await loadTrusted({ allowTrustedInput: true }).debuggerPermitted(), true);
    assert.equal(await loadTrusted({ allowTrustedInput: false }).debuggerPermitted(), false);
});

test("without a debugger API the switch changes nothing", async () => {
    assert.equal(await loadTrusted({ allowTrustedInput: true, hasDebugger: false }).debuggerPermitted(), false);
});
