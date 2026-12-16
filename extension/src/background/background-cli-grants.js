"use strict";

// Sites allowed from a terminal (`tabdeputy allow`), for a user who reaches the
// computer only over SSH. Off until the user sets a PIN in the options page.
// Every grant needs that PIN, which the `tabdeputy` command reads from the
// terminal, so an agent that can run commands still cannot allow a site for
// itself (see "Website access" in docs/design.md). Only a slow, salted hash of
// the PIN is kept, and five wrong PINs in a row turn the feature off.

const CLI_PIN_KEY = "cliGrantPin";
const CLI_FAILURES_KEY = "cliGrantFailures";
const CLI_MAX_FAILURES = 5;
const CLI_PIN_MIN_LENGTH = 6;
const CLI_PIN_ITERATIONS = 600_000;

/** @param {Uint8Array} bytes */
function bytesToBase64(bytes) {
    return btoa(String.fromCharCode(...bytes));
}

/** @param {string} text */
function base64ToBytes(text) {
    return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/**
 * PBKDF2-SHA-256 of the PIN.
 * @param {string} pin @param {Uint8Array<ArrayBuffer>} salt @param {number} iterations
 */
async function cliPinHash(pin, salt, iterations) {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
    return new Uint8Array(bits);
}

/**
 * Sets the PIN, which turns command-line grants on, or with `null` turns them off.
 * @param {string | null} pin
 */
async function setCliPin(pin) {
    if (pin === null) {
        await browser.storage.local.remove([CLI_PIN_KEY, CLI_FAILURES_KEY]);
        return;
    }
    if (typeof pin !== "string" || pin.length < CLI_PIN_MIN_LENGTH) {
        throw new Error(`The PIN needs at least ${CLI_PIN_MIN_LENGTH} characters.`);
    }
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await cliPinHash(pin, salt, CLI_PIN_ITERATIONS);
    await browser.storage.local.set({
        [CLI_PIN_KEY]: { salt: bytesToBase64(salt), hash: bytesToBase64(hash), iterations: CLI_PIN_ITERATIONS },
        [CLI_FAILURES_KEY]: 0,
    });
}

async function cliGrantsEnabled() {
    const stored = await browser.storage.local.get(CLI_PIN_KEY);
    return Boolean(stored[CLI_PIN_KEY]);
}

function cliGrantsOffError() {
    return toolError(
        "cli_grants_off",
        "Allowing sites from the command line is off. Turn it on by setting a PIN in tabdeputy's options, at the computer.",
        "ask_user",
    );
}

/** @param {unknown} pin */
async function checkCliPin(pin) {
    const stored = await browser.storage.local.get([CLI_PIN_KEY, CLI_FAILURES_KEY]);
    const record = /** @type {{salt: string, hash: string, iterations: number} | undefined} */ (stored[CLI_PIN_KEY]);
    if (!record) throw cliGrantsOffError();
    const hash = await cliPinHash(typeof pin === "string" ? pin : "", base64ToBytes(record.salt), record.iterations);
    const expected = base64ToBytes(record.hash);
    let difference = hash.length ^ expected.length;
    for (let i = 0; i < hash.length; i++) difference |= hash[i] ^ (expected[i] ?? 0);
    if (difference === 0) {
        await browser.storage.local.set({ [CLI_FAILURES_KEY]: 0 });
        return;
    }
    const failures = (Number(stored[CLI_FAILURES_KEY]) || 0) + 1;
    if (failures >= CLI_MAX_FAILURES) {
        await browser.storage.local.remove([CLI_PIN_KEY, CLI_FAILURES_KEY]);
        throw toolError(
            "cli_grants_locked",
            `Wrong PIN ${failures} times in a row, so allowing sites from the command line is now off. Set a new PIN in tabdeputy's options, at the computer.`,
            "ask_user",
        );
    }
    await browser.storage.local.set({ [CLI_FAILURES_KEY]: failures });
    const left = CLI_MAX_FAILURES - failures;
    throw toolError(
        "wrong_pin",
        `Wrong PIN. ${left} more ${left === 1 ? "try" : "tries"} before allowing sites from the command line turns off.`,
        "ask_user",
    );
}

/**
 * A pattern the command line may allow: one http(s) site, never every site or this browser's store.
 * @param {unknown} pattern
 */
function checkCliPattern(pattern) {
    const parsed = typeof pattern === "string" ? parsePattern(pattern) : null;
    if (!parsed || parsed.scheme === "*" || parsed.host === "*") {
        throw toolError("invalid_input", `${pattern} is not a site pattern such as https://example.com/*.`, "fix_input");
    }
    if (STORE_HOSTS.has(parsed.host)) {
        throw toolError("restricted_page", `tabdeputy never works on ${parsed.host}.`, "fix_input");
    }
    // Even with the PIN: an agent with a shell can run `tabdeputy allow`.
    if (isSensitiveHost(parsed.host)) {
        throw toolError(
            "sensitive_site",
            `${parsed.host} can show saved passwords or change how you sign in, so only the tabdeputy button in the browser can allow it.`,
            "ask_user",
        );
    }
}

// One command at a time, so two wrong PINs sent together both count.
/** @type {Promise<unknown>} */
let cliGrantQueue = Promise.resolve();

/** @typedef {{action?: string, sites?: unknown, always?: boolean, pin?: string}} CliGrantParams */

/**
 * `tabdeputy allow`, `disallow` and `allowed`.
 * @param {CliGrantParams} params
 * @returns {Promise<object>}
 */
function handleCliGrant(params) {
    const run = cliGrantQueue.then(() => runCliGrant(params ?? {}));
    cliGrantQueue = run.catch(() => {});
    return run;
}

/** @param {CliGrantParams} params */
async function runCliGrant({ action, sites, always, pin }) {
    const patterns = Array.isArray(sites) ? sites : [];
    if (action === "list") {
        // A site allowed both ways lasts until it is removed.
        const chosen = await chosenGrants();
        const session = new Set((await sessionGrants()).filter((p) => !chosen.includes(p)));
        const grants = [...new Set([...(await effectiveGrants()), ...(await effectiveSensitiveGrants())])].map((pattern) => ({
            pattern,
            until: session.has(pattern) ? "restart" : "removed",
        }));
        return { enabled: await cliGrantsEnabled(), grants };
    }
    if (patterns.length === 0) throw toolError("invalid_input", "Name at least one site.", "fix_input");
    if (action === "disallow") {
        // Needs no PIN: taking a site away can't widen what agents reach.
        const chosen = await chosenGrants();
        const session = await sessionGrants();
        const sensitive = await chosenSensitiveGrants();
        const removed = patterns.filter((p) => chosen.includes(p) || session.includes(p) || sensitive.includes(p));
        await setChosenGrants(chosen.filter((p) => !patterns.includes(p)));
        await setSessionGrants(session.filter((p) => !patterns.includes(p)));
        await setChosenSensitiveGrants(sensitive.filter((p) => !patterns.includes(p)));
        await forgetExpectedGrants(patterns);
        await loadGrantedOrigins();
        return { removed };
    }
    if (action !== "allow") throw toolError("invalid_input", `Unknown action ${action}.`, "fix_input");

    for (const pattern of patterns) checkCliPattern(pattern);
    await checkCliPin(pin);
    // All or nothing: every site must already be open to the extension.
    for (const pattern of patterns) {
        if (!(await browser.permissions.contains({ origins: [pattern] }))) {
            throw toolError(
                "browser_not_granted",
                `The browser hasn't let tabdeputy reach ${pattern}. At the computer, set the PIN again in tabdeputy's options and accept the browser's prompt to let tabdeputy reach websites; tabdeputy still uses only the sites you allow.`,
                "ask_user",
            );
        }
    }
    if (always) {
        await setChosenGrants([...(await chosenGrants()), ...patterns]);
        await setSessionGrants((await sessionGrants()).filter((p) => !patterns.includes(p)));
    } else {
        const chosen = await chosenGrants();
        await setSessionGrants([...(await sessionGrants()), ...patterns.filter((p) => !chosen.includes(p))]);
    }
    await loadGrantedOrigins();
    await clearAwaitingGranted();
    return { allowed: patterns, until: always ? "removed" : "restart" };
}
