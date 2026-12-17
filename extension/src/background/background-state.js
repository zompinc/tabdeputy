"use strict";

// Server, tab and website-access state, and the errors that describe it.
//
// Adapted from MCPSafari's background-state.js. Safari answers
// `permissions.contains` from the manifest and gives every tab's URL to the
// extension, so MCPSafari learns grants by probing pages. Chromium and Firefox
// answer for what the user granted, so here the browser's own permission list
// is the record, and no page is ever probed.

// --- Servers -----------------------------------------------------------
//
// A server is named by `serverKey`: the host's session and the id the host gave
// the server, as `<session>:<id>`. A host numbers its servers from 1 each time
// it starts, so the session keeps a pin made for one run from passing to the
// next server that gets the same number.

/** @type {Map<string, {tabId: number, run: string|null}>} The tab each server pinned with select_tab. */
const pinnedTabs = new Map();

/**
 * The tabs an agent opened, each with the key of the server that opened it.
 * They are the only ones `close_tab` closes, and each only by its own agent
 * while that agent is connected. Every other tab may be the user's, holding
 * something they haven't saved.
 * @type {Map<number, string|null>}
 */
const agentTabs = new Map();

// The pin belongs to one run of one server, and the key already says which.
/** @param {string} serverKey */
async function serverRunFingerprint(serverKey) {
    return serverKey;
}

/** @param {string} serverKey */
async function currentPin(serverKey) {
    return pinnedTabs.get(serverKey);
}

// --- Errors ------------------------------------------------------------

/**
 * @param {string} code
 * @param {string | undefined} message
 * @param {string} recoveryAction
 * @param {boolean} [retryable]
 */
function toolError(code, message, recoveryAction, retryable = false) {
    const error = new Error(message);
    error.code = code;
    error.retryable = retryable;
    error.recoveryAction = recoveryAction;
    return error;
}

// The tab navigated between the grant check and the call reaching the page,
// which refused it (content.js, and the page-world checks of javascript_tool).
const PAGE_CHANGED_MESSAGE = "The page changed to another site before tabdeputy could act, so nothing was done. Check where the tab is now, then try again.";

function pageChangedError() {
    return toolError("page_changed", PAGE_CHANGED_MESSAGE, "retry", true);
}

/** @param {{ error?: string, errorCode?: unknown, recoveryAction?: unknown, retryable?: unknown }} response */
function toolErrorFromResponse(response) {
    return toolError(
        typeof response.errorCode === "string" ? response.errorCode : "extension_error",
        response.error,
        typeof response.recoveryAction === "string" ? response.recoveryAction : "inspect_error",
        response.retryable === true,
    );
}

// The agent cannot grant a site; only the user can, with a click in the
// extension's popup. Retryable, because once they have, the same call works.
// A frame inside an allowed page whose own site the user hasn't allowed, such
// as a payment or sign-in frame from another company. Allowing a page doesn't
// allow what it embeds.
/** @param {string | null | undefined} origin */
function frameNotAllowedError(origin) {
    const site = origin ? ` (${origin})` : "";
    return toolError(
        "frame_not_allowed",
        `That part of the page is a frame from another site${site}, which the user hasn't allowed. `
            + `Work in the rest of the page, or ask the user to allow that site too.`,
        "ask_user",
    );
}

/** @param {string | null} origin */
function permissionRequiredError(origin) {
    const site = origin ? `this tab's site (${origin})` : "this tab's site";
    return toolError(
        "permission_required",
        `tabdeputy isn't allowed on ${site}. Ask the user to click the tabdeputy button in the browser's `
            + `toolbar while this tab is showing and choose "${isSensitiveOrigin(origin) ? "Allow agents here anyway" : "Allow on this site"}" (the button shows "!" `
            + `on tabs waiting for access). The browser's own site access setting for extensions `
            + `doesn't count; only this button does. Then retry.`,
        "ask_user",
        true,
    );
}

// Pages no agent may act on, granted or not: the browser's own pages, other
// extensions' pages and the browser's own extension store. See docs/design.md.
/** @param {string | undefined} url */
function restrictedPageError(url) {
    let where = "this page";
    try {
        // A web address can only be refused as the store, so name its host.
        const { protocol, host } = new URL(/** @type {string} */ (url));
        where = /^https?:$/.test(protocol) ? host : `${protocol.replace(/:$/, "")} pages`;
    } catch (_) { /* keep the generic name */ }
    return toolError(
        "restricted_page",
        `tabdeputy never acts on ${where}: browser settings, extension pages and this browser's extension store `
            + "are off limits. Navigate the tab to a website first.",
        "inspect_error",
    );
}

/** @param {string | null} origin */
function navigationNotAllowedError(origin) {
    if (isSensitiveOrigin(origin)) {
        return toolError(
            "navigation_not_allowed",
            `Navigating to ${origin} was refused: it can show the user's saved passwords or change how they sign in, `
                + "so allowing every site or navigation to any site doesn't cover it. Only the user can allow it, "
                + "on its own, from the tabdeputy button.",
            "ask_user",
        );
    }
    return toolError(
        "navigation_not_allowed",
        `Navigating to ${origin ?? "that address"} was refused: tabdeputy only opens sites the user has `
            + "allowed, so text read on one site cannot be carried to another in a URL. Ask the user to "
            + "allow the site from the tabdeputy button, or to turn on navigation to any site in tabdeputy's options.",
        "ask_user",
    );
}

function javascriptDisabledError() {
    return toolError(
        "javascript_disabled",
        "javascript_tool is off. Running script in a signed-in page can read anything there and send it "
            + "anywhere, so the user has to turn it on in tabdeputy's options. Use the other tools instead, "
            + "or ask the user.",
        "ask_user",
    );
}

/** @param {number} tabId @param {boolean} [pinned] */
function tabClosedError(tabId, pinned = true) {
    return toolError(
        "tab_closed",
        pinned
            ? `The tab pinned with select_tab (id ${tabId}) no longer exists, so this call was not run. `
                + "Call tabs_context to list the open tabs, then select_tab again."
            : `Tab ${tabId} no longer exists, so this call was not run. Call tabs_context to list the open tabs.`,
        "call_tabs_context",
    );
}

// A page whose content script belongs to an earlier load of the extension. In
// Chromium the old script's connection to the extension is gone after an update
// or reload, and only loading the page again gives it a working one.
function pageNeedsReloadError() {
    return toolError(
        "page_needs_reload",
        "This tab was open when tabdeputy was last updated or reloaded, and the page has to load again "
            + "before tabdeputy can reach it. Nothing was done. If this session opened the tab, reload it with "
            + "navigate and action reload, then retry. Otherwise ask the user to reload it: it may hold "
            + "something they typed and haven't saved.",
        "reload_page",
        true,
    );
}

const REPLY_LOST_CODE = "reply_lost";

/** @param {string} action */
function replyLostError(action) {
    return toolError(
        REPLY_LOST_CODE,
        `The page went away before it answered ${action}, so the result is not known. The call may `
            + "already have run, so it was not sent again. Read the page (snapshot or read_page) to see "
            + "where things stand before repeating it.",
        "inspect_error",
    );
}

/** @param {string | null} origin */
function pageNotRespondingError(origin) {
    return toolError(
        "page_not_responding",
        `${origin ? `This tab (${origin})` : "This tab"} didn't answer in time. The page may be busy, or `
            + "the browser may have paused it because it isn't showing. Retry, or call select_tab on it first.",
        "retry",
        true,
    );
}

// A wait that ran out on a hidden page already says so; the browser has
// nothing to add that MCPSafari's Safari-specific advice would.
/** @param {unknown} _params @param {unknown} err */
async function hiddenWaitError(_params, err) {
    return err;
}

/**
 * @param {unknown} id
 * @param {unknown} error
 * @param {number | null} [resolvedTabId]
 */
function failureResponse(id, error, resolvedTabId = null) {
    const failure = /** @type {Error & { details?: unknown }} */ (error);
    return {
        id,
        success: false,
        data: failure && failure.details ? JSON.stringify(failure.details) : null,
        error: String(failure.message || failure),
        errorCode: typeof failure.code === "string" ? failure.code : "extension_error",
        retryable: failure.retryable === true,
        recoveryAction: typeof failure.recoveryAction === "string" ? failure.recoveryAction : "inspect_error",
        resolvedTabId,
    };
}

// Whether a message comes from one of tabdeputy's own pages (the popup or the
// options page) rather than a content script. Compared without regard to
// case: Safari may write the extension's host in another case in a sender's
// URL than `getURL` does.
//
// Safari 17 leaves out what Chromium and Firefox give. The options page's
// message has no `url`, only its tab's; the popup's has only the extension's
// id. A content script's always has its page's `url` and tab, since content
// scripts don't run in the extension's own pages, so neither fallback lets a
// web page through. Chromium and Firefox always give the `url`, so there it is
// the only thing that counts.
/** @param {chrome.runtime.MessageSender | undefined} sender */
function fromExtensionPage(sender) {
    if (!sender || sender.id !== browser.runtime.id) return false;
    const url = IS_SAFARI ? sender.url ?? sender.tab?.url : sender.url;
    if (typeof url === "string") {
        return url.toLowerCase().startsWith(browser.runtime.getURL("").toLowerCase());
    }
    if (!IS_SAFARI) return false;
    // Only an extension page sends a message from no tab or frame, and never
    // with a web origin.
    const webOrigin = typeof sender.origin === "string" && sender.origin !== "null";
    return sender.tab === undefined && sender.frameId === undefined && !webOrigin;
}

// --- Origins and website access ----------------------------------------

// The part of a URL with no secrets in it, and what the user grants by.
/** @param {string | null | undefined} url */
function originOfUrl(url) {
    try {
        if (!url) return null;
        const origin = new URL(url).origin;
        return origin && origin !== "null" ? origin : null;
    } catch {
        return null;
    }
}

/** @param {number} tabId */
async function originOfTab(tabId) {
    try {
        const tab = await withDeadline(browser.tabs.get(tabId), PERMISSION_PROBE_TIMEOUT_MS);
        return tab ? originOfUrl(tab.url) : null;
    } catch {
        return null;
    }
}

/**
 * What the user has granted, read at startup and whenever a grant changes, so a
 * listing of many tabs needs no call per tab. A site counts only when the user
 * allowed it through tabdeputy's own popup or options page (USER_GRANTS_KEY) and
 * the browser grants it too. The browser's grant alone is not enough: Firefox
 * turns on an extension's optional host permissions without asking (it did so
 * for a temporary add-on in Firefox 161, "Access your data for all websites"),
 * and either browser lets the user flip them in its own settings, which no
 * one reading tabdeputy's popup would take for a grant to agents. Match patterns name a scheme and host and ignore the
 * port, as the browser does: `https://example.com/*`, or `https://*.example.com/*`
 * for a domain and its subdomains. `allSitesGranted` is set when the user
 * granted every site at once.
 *
 * @type {Array<{scheme: string, host: string, subdomains: boolean}>}
 */
const grantedPatterns = [];
let allSitesGranted = false;

/**
 * Sites that show the user's saved passwords, or change how they sign in, as
 * ordinary page text that withholding password fields can't catch. None counts
 * as allowed through any wider grant: not every site, not a pattern for its
 * domain, not the command line, not even an ordinary grant of the site itself.
 * Each needs its own grant from the popup (SENSITIVE_GRANTS_KEY), after a
 * warning. Not every such site is here; these are the obvious ones.
 */
const SENSITIVE_HOSTS = new Set([
    "passwords.google.com",
    "myaccount.google.com",
    "account.live.com",
    "account.microsoft.com",
    "mysignins.microsoft.com",
    "account.apple.com",
    "appleid.apple.com",
    "vault.bitwarden.com",
    "vault.bitwarden.eu",
    "app.dashlane.com",
    "lastpass.com",
    "pass.proton.me",
    "account.proton.me",
    "keepersecurity.com",
    "keepersecurity.eu",
]);
// Domains whose every subdomain is a vault (1Password names one per account).
// A subdomain of a host above counts too.
const SENSITIVE_DOMAINS = ["1password.com", "1password.eu", "1password.ca"];

/** @param {string} host */
function isSensitiveHost(host) {
    const name = String(host).toLowerCase().replace(/\.$/, "");
    return [...SENSITIVE_HOSTS, ...SENSITIVE_DOMAINS].some((d) => name === d || name.endsWith(`.${d}`));
}

/** @param {string | null | undefined} origin */
function isSensitiveOrigin(origin) {
    try {
        return isSensitiveHost(new URL(/** @type {string} */ (origin)).hostname);
    } catch {
        return false;
    }
}

// The sensitive sites the user allowed on their own, as `https://host`.
/** @type {Set<string>} */
const sensitiveGranted = new Set();

/** @param {string} pattern */
function parsePattern(pattern) {
    const match = /^(https?|\*):\/\/(\*\.)?([^/*]+)\/.*$/.exec(pattern);
    if (!match) return null;
    return { scheme: match[1], host: match[3].toLowerCase(), subdomains: Boolean(match[2]) };
}

// The pattern a grant from the popup asks for: this site's scheme and host.
/** @param {string} origin */
function patternForOrigin(origin) {
    const url = new URL(origin);
    return `${url.protocol}//${url.hostname}/*`;
}

// The storage key of the patterns the user allowed through tabdeputy's pages
// (pages/grants.js writes it).
const USER_GRANTS_KEY = "userGrants";
// Patterns a test build treats as allowed through tabdeputy; filled in by
// scripts/build-extension.mjs only when TABDEPUTY_TEST_ORIGINS is set.
/** @type {string[]} */
const TEST_GRANTS = [];

/** @returns {Promise<unknown[]>} */
async function chosenGrants() {
    const stored = await browser.storage.local.get(USER_GRANTS_KEY);
    return Array.isArray(stored[USER_GRANTS_KEY]) ? stored[USER_GRANTS_KEY] : [];
}

/** @param {unknown[]} patterns */
async function setChosenGrants(patterns) {
    await browser.storage.local.set({ [USER_GRANTS_KEY]: [...new Set(patterns)] });
}

// The sensitive sites the user allowed one by one from the popup.
const SENSITIVE_GRANTS_KEY = "sensitiveGrants";

/** @returns {Promise<unknown[]>} */
async function chosenSensitiveGrants() {
    const stored = await browser.storage.local.get(SENSITIVE_GRANTS_KEY);
    return Array.isArray(stored[SENSITIVE_GRANTS_KEY]) ? stored[SENSITIVE_GRANTS_KEY] : [];
}

/** @param {unknown[]} patterns */
async function setChosenSensitiveGrants(patterns) {
    await browser.storage.local.set({ [SENSITIVE_GRANTS_KEY]: [...new Set(patterns)] });
}

// Patterns allowed from the command line until the browser restarts
// (background-cli-grants.js). Session storage is cleared when it does.
const SESSION_GRANTS_KEY = "sessionGrants";

/** @returns {Promise<unknown[]>} */
async function sessionGrants() {
    const stored = await browser.storage.session.get(SESSION_GRANTS_KEY);
    return Array.isArray(stored[SESSION_GRANTS_KEY]) ? stored[SESSION_GRANTS_KEY] : [];
}

/** @param {unknown[]} patterns */
async function setSessionGrants(patterns) {
    await browser.storage.session.set({ [SESSION_GRANTS_KEY]: [...new Set(patterns)] });
}

// A grant the popup or options page is asking the browser for. Chrome closes
// the popup when its permission prompt opens, so the page may not live to
// record the answer; the background records it instead when the browser
// reports the grant. Kept in session storage, since the service worker can be
// stopped while the prompt is open, and only for EXPECTED_GRANT_MS.
const EXPECTED_GRANTS_KEY = "expectedGrants";
const EXPECTED_SENSITIVE_GRANTS_KEY = "expectedSensitiveGrants";
const EXPECTED_GRANT_MS = 5 * 60_000;

// A sensitive site's grant is expected under its own key, so that it is
// recorded as one (SENSITIVE_GRANTS_KEY).
/** @param {unknown[]} patterns @param {boolean} [sensitive] */
async function expectGrants(patterns, sensitive = false) {
    const key = sensitive ? EXPECTED_SENSITIVE_GRANTS_KEY : EXPECTED_GRANTS_KEY;
    const stored = await browser.storage.session.get(key);
    /** @type {Record<string, number>} */
    const expected = { .../** @type {object} */ (stored[key] ?? {}) };
    const until = Date.now() + EXPECTED_GRANT_MS;
    for (const pattern of patterns) {
        if (typeof pattern === "string") expected[pattern] = until;
    }
    await browser.storage.session.set({ [key]: expected });
}

// After the browser reports a grant: each grant still expected that the
// browser now holds joins the user's choices.
// A site the user stops allowing is no longer expected either. Chrome keeps
// granting every site the content scripts match, so an expectation left over
// from an earlier allow would otherwise restore the site at the next grant.
/** @param {string[]} patterns */
async function forgetExpectedGrants(patterns) {
    for (const key of [EXPECTED_GRANTS_KEY, EXPECTED_SENSITIVE_GRANTS_KEY]) {
        const stored = await browser.storage.session.get(key);
        /** @type {Record<string, number>} */
        const expected = { .../** @type {object} */ (stored[key] ?? {}) };
        for (const pattern of patterns) delete expected[pattern];
        await browser.storage.session.set({ [key]: expected });
    }
}

async function recordExpectedGrants() {
    for (const sensitive of [false, true]) {
        const key = sensitive ? EXPECTED_SENSITIVE_GRANTS_KEY : EXPECTED_GRANTS_KEY;
        const stored = await browser.storage.session.get(key);
        const expected = stored[key] ?? {};
        const now = Date.now();
        const granted = [];
        /** @type {Record<string, number>} */
        const waiting = {};
        for (const [pattern, until] of Object.entries(expected)) {
            if (until <= now) continue;
            if (await browser.permissions.contains({ origins: [pattern] })) granted.push(pattern);
            else waiting[pattern] = until;
        }
        await browser.storage.session.set({ [key]: waiting });
        if (granted.length === 0) continue;
        if (sensitive) await setChosenSensitiveGrants([...(await chosenSensitiveGrants()), ...granted]);
        else await setChosenGrants([...(await chosenGrants()), ...granted]);
    }
}

/** The patterns in force: chosen through tabdeputy and granted by the browser. */
async function effectiveGrants() {
    const chosen = [...(await chosenGrants()), ...(await sessionGrants())];
    // `contains` answers for what was granted. `getAll` is not used: it also
    // lists the content scripts' `<all_urls>` match, which grants nothing while
    // the user hasn't (measured in Edge 158).
    const confirmed = [];
    for (const pattern of new Set([...chosen, ...TEST_GRANTS])) {
        if (typeof pattern !== "string") continue;
        if (await browser.permissions.contains({ origins: [pattern] })) confirmed.push(pattern);
    }
    return confirmed;
}

/** The sensitive sites in force: allowed one by one and granted by the browser. */
async function effectiveSensitiveGrants() {
    /** @type {string[]} */
    const confirmed = [];
    for (const pattern of new Set(await chosenSensitiveGrants())) {
        const parsed = typeof pattern === "string" ? parsePattern(pattern) : null;
        if (!parsed || parsed.scheme !== "https" || parsed.subdomains || !isSensitiveHost(parsed.host)) continue;
        // A pattern that parsed is a string.
        const site = /** @type {string} */ (pattern);
        if (await browser.permissions.contains({ origins: [site] })) confirmed.push(site);
    }
    return confirmed;
}

async function loadGrantedOrigins() {
    const confirmed = await effectiveGrants();
    const sensitive = await effectiveSensitiveGrants();
    sensitiveGranted.clear();
    for (const pattern of sensitive) sensitiveGranted.add(`https://${parsePattern(pattern)?.host}`);
    grantedPatterns.length = 0;
    allSitesGranted = false;
    for (const pattern of confirmed) {
        if (pattern === "<all_urls>" || pattern === "*://*/*") {
            allSitesGranted = true;
            continue;
        }
        const parsed = parsePattern(pattern);
        if (parsed) grantedPatterns.push(parsed);
    }
}

// Schemes no tool may touch, whatever was granted.
const RESTRICTED_URL = /^(chrome|edge|brave|opera|vivaldi|about|moz-extension|chrome-extension|safari-web-extension|extension|devtools|view-source|chrome-search|chrome-untrusted):/i;
// The extension store of the browser tabdeputy runs in. Each browser already
// keeps extensions off its own store (Firefox also off other Mozilla hosts,
// which it enforces itself); tabdeputy refuses the same hosts only to give a
// clear error, and adds no limit of its own: another browser's store is an
// ordinary site the user may allow.
function storeHosts() {
    if (typeof browser.runtime?.getBrowserInfo === "function") {
        return ["addons.mozilla.org", "accounts-static.cdn.mozilla.net"];
    }
    const brands = globalThis.navigator?.userAgentData?.brands ?? [];
    const edge = brands.some((b) => b.brand === "Microsoft Edge");
    return ["chrome.google.com", "chromewebstore.google.com", ...(edge ? ["microsoftedge.microsoft.com"] : [])];
}
const STORE_HOSTS = new Set(storeHosts());

/** @param {unknown} url */
function isRestrictedUrl(url) {
    if (typeof url !== "string" || url === "") return false;
    if (RESTRICTED_URL.test(url)) return !/^about:blank$/i.test(url);
    try {
        return STORE_HOSTS.has(new URL(url).hostname);
    } catch {
        return false;
    }
}

/** @param {string | null | undefined} origin */
function originGranted(origin) {
    if (!origin || !/^https?:/i.test(origin)) return false;
    const url = new URL(origin);
    const scheme = url.protocol.replace(/:$/, "");
    const host = url.hostname.toLowerCase();
    if (isSensitiveHost(host)) return sensitiveGranted.has(`${scheme}://${host}`);
    if (allSitesGranted) return true;
    return grantedPatterns.some((p) =>
        (p.scheme === "*" || p.scheme === scheme)
        && (host === p.host || (p.subdomains && host.endsWith(`.${p.host}`))));
}

// Whether the tab may be acted on. Without the "tabs" permission the browser
// hands over a tab's URL only when its site is granted (or for the tab the user
// just invoked the extension on), so a tab with no URL is not granted; one with
// a URL is checked against the granted origins, which `activeTab` does not add to.
/** @param {number} tabId */
async function ensureTabAccess(tabId) {
    let tab;
    try {
        tab = await withDeadline(browser.tabs.get(tabId), PERMISSION_PROBE_TIMEOUT_MS);
    } catch (err) {
        if (err instanceof DeadlineExceeded) throw pageNotRespondingError(null);
        if (await tabIsGone(tabId)) throw tabClosedError(tabId, false);
        throw err;
    }
    if (isRestrictedUrl(tab.url)) throw restrictedPageError(tab.url);
    const origin = originOfUrl(tab.url);
    if (!originGranted(origin)) {
        markAwaitingAccess(tabId, origin);
        throw permissionRequiredError(origin);
    }
    clearAwaitingAccess(tabId);
    return origin;
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} tabId
 * @param {number} [ms]
 * @returns {Promise<T>}
 */
async function withPermissionDeadline(promise, tabId, ms = PERMISSION_DEADLINE_MS) {
    try {
        return await withDeadline(promise, ms);
    } catch (err) {
        if (!(err instanceof DeadlineExceeded)) throw err;
        throw pageNotRespondingError(await originOfTab(tabId));
    }
}

/** @param {number} tabId */
async function tabIsGone(tabId) {
    try {
        const tabs = await withDeadline(browser.tabs.query({}), TAB_LISTING_TIMEOUT_MS);
        return !tabs.some((tab) => tab.id === tabId);
    } catch {
        return false;
    }
}

// --- Settings ------------------------------------------------------------
//
// The user's switches from the options page, all off by default (see the
// threat model in docs/design.md).

const settings = {
    allowNavigateAnywhere: false,
    allowJavascript: false,
    // Chromium only: trusted input and screenshots through the debugger.
    allowTrustedInput: false,
    allowNativeInput: false,
};

async function loadSettings() {
    const stored = await browser.storage.local.get(Object.keys(settings));
    for (const key of /** @type {(keyof typeof settings)[]} */ (Object.keys(settings))) settings[key] = stored[key] === true;
    // A test build (TEST_GRANTS filled in) starts with the debugger and real
    // input on, so an automated run needs no click in the options page.
    if (TEST_GRANTS.length > 0) {
        if (stored.allowTrustedInput === undefined) settings.allowTrustedInput = true;
        if (stored.allowNativeInput === undefined) settings.allowNativeInput = true;
    }
}

// `navigate` and `tabs_create` may open only granted sites unless the user has
// allowed navigation anywhere. `about:blank` opens nothing and is always fine.
/** @param {unknown} url */
function ensureNavigationAllowed(url) {
    if (typeof url !== "string" || url === "" || /^about:blank$/i.test(url)) return;
    if (isRestrictedUrl(url)) throw restrictedPageError(url);
    if (!/^https?:/i.test(url)) {
        throw toolError("invalid_input", "Only http and https URLs can be opened.", "fix_input");
    }
    const origin = originOfUrl(url);
    if (settings.allowNavigateAnywhere && !isSensitiveOrigin(origin)) return;
    if (!originGranted(origin)) throw navigationNotAllowedError(origin);
}

// --- Page visibility -----------------------------------------------------

/** @type {Map<number, { visibility: string, report: number }>} */
const pageVisibilityReports = new Map();
let pageVisibilityReportCount = 0;

/** @param {number} tabId @param {{ pageVisibility?: unknown } | null | undefined} response */
function notePageVisibility(tabId, response) {
    if (response && typeof response.pageVisibility === "string") {
        pageVisibilityReportCount += 1;
        pageVisibilityReports.set(tabId, { visibility: response.pageVisibility, report: pageVisibilityReportCount });
    }
}

/** @param {number | null | undefined} tabId @param {number} since */
function pageVisibilityFields(tabId, since) {
    const latest = tabId == null ? undefined : pageVisibilityReports.get(tabId);
    return latest && latest.report > since && latest.visibility === "hidden" ? { pageVisibility: "hidden" } : {};
}

// --- Storage ---------------------------------------------------------------

/** @param {"local" | "session" | "sync"} area @param {Record<string, unknown>} values */
function writeStorage(area, values) {
    try {
        const storage = browser.storage && browser.storage[area];
        if (storage) Promise.resolve(storage.set(values)).catch(() => {});
    } catch (_) { /* storage may not be available */ }
}

// --- Access the user hasn't given yet -----------------------------------
//
// A refused call marks its tab with "!" on the toolbar button, so the user can
// see which tab is waiting and grant it from the popup there.

/** @type {Map<number, string|null>} tabId to the origin a call was refused for. */
const tabsAwaitingAccess = new Map();

/** @param {number} tabId @param {string | null} origin */
function markAwaitingAccess(tabId, origin) {
    tabsAwaitingAccess.set(tabId, origin);
    setTabBadge(tabId, "!", origin ? `tabdeputy is waiting for access to ${new URL(origin).host}` : "tabdeputy is waiting for access");
}

// null rather than "": the tab then shows the browser-wide badge again, such
// as "off" while disconnected, instead of an empty one of its own.
/** @param {number} tabId */
function clearAwaitingAccess(tabId) {
    if (tabsAwaitingAccess.delete(tabId)) setTabBadge(tabId, null, null);
}

// After a grant, every tab whose site it covers stops waiting. A tab refused
// while the browser hid its URL has no origin on record, so its URL is read
// again now that the grant may have made it visible.
async function clearAwaitingGranted() {
    for (const [tabId, waiting] of [...tabsAwaitingAccess]) {
        let origin = waiting;
        if (origin === null) {
            try {
                origin = originOfUrl((await browser.tabs.get(tabId)).url);
            } catch {
                continue;
            }
        }
        if (originGranted(origin)) clearAwaitingAccess(tabId);
    }
}

/** @param {number} tabId @param {string | null} text @param {string | null} title */
function setTabBadge(tabId, text, title) {
    /** @param {() => unknown} call */
    const quietly = (call) => {
        try { Promise.resolve(call()).catch(() => {}); } catch (_) { /* not supported */ }
    };
    quietly(() => browser.action.setBadgeText({ tabId, text: /** @type {string} */ (text) }));
    quietly(() => browser.action.setTitle({ tabId, title: /** @type {string} */ (title) }));
}
