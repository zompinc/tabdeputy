"use strict";

// Timeouts and the deadline helper the other background files measure against.
// Adapted from MCPSafari's background-config.js, without its WebSocket bridge
// and native-message retry settings.

const EXTENSION_VERSION = browser.runtime.getManifest().version;

const PERMISSION_PROBE_TIMEOUT_MS = 2000;
const PERMISSION_DEADLINE_MS = 10_000;
const TAB_LISTING_TIMEOUT_MS = 25_000;

class DeadlineExceeded extends Error {}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<T>}
 */
function withDeadline(promise, ms) {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    return Promise.race([
        promise,
        /** @type {Promise<never>} */ (new Promise((_, reject) => {
            timer = setTimeout(() => reject(new DeadlineExceeded()), ms);
        })),
    ]).finally(() => clearTimeout(timer));
}

/** @param {number} ms */
function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
