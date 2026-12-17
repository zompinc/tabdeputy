// Adapted from MCPSafari's Tests/helpers/extension-sources.mjs.
import { fileURLToPath } from "node:url";
import { readExtensionSource } from "../../../scripts/extension-source.mts";

const CONTENT = new URL("../../src/content/", import.meta.url);
const BACKGROUND = new URL("../../src/background/", import.meta.url);

/** The content script files, in the order the manifest injects them. */
export const CONTENT_SCRIPT_FILES = [
    "url-redaction.js",
    "content-core.js",
    "content-snapshot.js",
    "content-target.js",
    "content-input.js",
    "content-gesture.js",
    "dialog-interceptor.js",
    "content-io.js",
    "content.js",
];

/**
 * The content script as one source string. Every file is its own IIFE sharing
 * one namespace on the isolated world, so running them back to back in one
 * realm is the same as injecting them in order.
 */
export function contentScriptSource(): string {
    return CONTENT_SCRIPT_FILES.map((file) => readExtensionSource(fileURLToPath(new URL(file, CONTENT)))).join("\n");
}

export function extensionSource(file: string): string {
    for (const dir of [CONTENT, BACKGROUND]) {
        try {
            return readExtensionSource(fileURLToPath(new URL(file, dir)));
        } catch (_) { /* try the next */ }
    }
    throw new Error(`no extension source named ${file}`);
}
