"use strict";

// Tab and window tools. Adapted from MCPSafari's background-tabs.js.

// --- Tab Handlers ----------------------------------------------------

// Secrets in URLs are redacted by url-redaction.js, shared with the content
// script.

// --- What a tab may say about itself ---------------------------------

// A tab on a site the user has not granted is listed without its URL and
// title, so the listing is not a browsing history. Its id stays usable, and
// the hint says what to ask the user for.
const NOT_GRANTED_HINT =
    "URL and title withheld: the user hasn't allowed tabdeputy on this site. A call on this tab fails "
    + "with permission_required until they allow it from the tabdeputy button in the browser's toolbar.";

/** @param {string | null | undefined} url */
function siteIsGranted(url) {
    if (typeof url === "string" && /^about:blank$/i.test(url)) return true;
    return originGranted(originOfUrl(url));
}

/** @param {string | null | undefined} url */
function tabAccessFields(url) {
    if (isRestrictedUrl(url)) return { access: "restricted" };
    return siteIsGranted(url)
        ? { access: "granted" }
        : { access: "not_granted", accessHint: NOT_GRANTED_HINT };
}

/** @param {number | undefined} _tabId @param {string | null | undefined} url */
async function confirmedAccessFields(_tabId, url) {
    return tabAccessFields(url);
}

// A URL as far as the tools may say it, wherever one is reported that is not a
// tab listing: a granted site's address with its secrets redacted, and for any
// other only its origin, which is as much as a listing says about it. Null when
// there is no origin to name (`file:`, `data:`).
/** @param {string | null | undefined} url */
function describeUrl(url) {
    return siteIsGranted(url) ? redactUrlSecrets(url) : originOfUrl(url);
}

// Who opened an agent's tab, as a listing says it to the server asking.
/** @param {number | undefined} tabId @param {string} serverPort */
function openedByFields(tabId, serverPort) {
    if (tabId === undefined || !agentTabs.has(tabId)) return {};
    const owner = agentTabs.get(tabId);
    if (owner === serverPort) return { openedBy: "you" };
    const label = connectedServerLabel(owner);
    return { openedBy: label ? `another agent (${label})` : "an agent that has disconnected" };
}

/** @param {string} serverPort */
async function handleTabsQuery(serverPort) {
    // One tab awaiting a permission decision is enough to hold up the whole
    // listing, and there is no probe that helps because the block belongs to no
    // single tab here. Failing with the reason beats the bridge timing out with
    // none, and this is the call every session starts with.
    let tabs;
    try {
        tabs = await withDeadline(browser.tabs.query({}), TAB_LISTING_TIMEOUT_MS);
    } catch (err) {
        if (!(err instanceof DeadlineExceeded)) throw err;
        throw permissionRequiredError(null);
    }
    return uniqueTabs(tabs).map((t) => {
        const access = tabAccessFields(t.url);
        return {
            id: t.id,
            ...(access.access === "granted" ? { url: redactUrlSecrets(t.url), title: t.title || "" } : {}),
            active: t.active,
            pinned: t.pinned || false,
            audible: t.audible || false,
            muted: t.mutedInfo ? t.mutedInfo.muted : false,
            status: t.status || "complete",
            windowId: t.windowId,
            index: t.index,
            ...access,
            ...openedByFields(t.id, serverPort),
        };
    });
}

// How far a new window sits from the window in front, down and to the right.
// The same size at an offset leaves a strip of each window showing, and a
// window with any part showing keeps drawing its page.
const NEW_WINDOW_OFFSET = 40;
// Placement is a nicety: a lookup slower than this opens the window wherever
// Safari puts it, rather than holding the call.
const NEW_WINDOW_PLACEMENT_DEADLINE_MS = 2000;

// The position and size for a new window, offset from the window in front, or
// nothing when that window does not say where it is.
async function newWindowPlacement() {
    let front;
    try {
        front = await withDeadline(browser.windows.getLastFocused(), NEW_WINDOW_PLACEMENT_DEADLINE_MS);
    } catch {
        return {};
    }
    const bounds = /** @type {const} */ (["left", "top", "width", "height"]);
    if (!front || !bounds.every((key) => Number.isFinite(front[key]))) return {};
    return {
        left: /** @type {number} */ (front.left) + NEW_WINDOW_OFFSET,
        top: /** @type {number} */ (front.top) + NEW_WINDOW_OFFSET,
        width: front.width,
        height: front.height,
    };
}

// How many times, NEW_WINDOW_TAB_POLL_MS apart, Safari's tab list is read for
// the tab of a window it has just opened, which it can list a moment late.
const NEW_WINDOW_TAB_ATTEMPTS = 20;
const NEW_WINDOW_TAB_POLL_MS = 100;

// A new window holding one new tab, for an agent that wants a window of its own:
// a window shows one tab at a time, so agents sharing one hide each other's pages.
//
// What Safari answers `windows.create` with can't be relied on to name the
// window it made. Measured on Safari 27.2, following that answer led to one of
// the user's existing tabs, and the caller then acted on a tab it never opened.
// So the tab is found by what is new: a tab that wasn't there before the call,
// in a window that wasn't either. When that doesn't single out one tab, the
// call fails rather than return a guess.
/** @param {string | undefined} url @param {string} owner */
async function createTabInNewWindow(url, owner) {
    // Firefox for Android has tabs but no windows.
    if (!browser.windows) {
        throw toolError("invalid_input", "This browser has no windows to open one in (Firefox for Android): omit newWindow.", "fix_input");
    }
    const before = await listTabsForNewWindow();
    const knownTabs = new Set(before.map((tab) => tab.id));
    const knownWindows = new Set(before.map((tab) => tab.windowId));

    const created = await browser.windows.create({
        ...(url ? { url } : {}),
        ...(await newWindowPlacement()),
    });
    // Safari's answer narrows the search only when it names a window that is
    // actually new. Two windows opened at once by two agents are told apart by it.
    const reported = Number.isInteger(created?.id) && !knownWindows.has(/** @type {number} */ (created?.id))
        ? /** @type {number} */ (created?.id)
        : null;
    // Safari can report the window's tab created before it lists it.
    if (reported !== null) awaitAgentWindowTab(reported, owner);

    for (let attempt = 0; attempt < NEW_WINDOW_TAB_ATTEMPTS; attempt += 1) {
        const fresh = (await listTabsForNewWindow()).filter((tab) =>
            !knownTabs.has(tab.id) && !knownWindows.has(tab.windowId)
            && (reported === null || tab.windowId === reported));
        const windows = new Set(fresh.map((tab) => tab.windowId));
        if (windows.size === 1) {
            if (reported !== null) agentWindowsAwaitingTab.delete(reported);
            return fresh.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))[0];
        }
        if (windows.size > 1) break;
        await delay(NEW_WINDOW_TAB_POLL_MS);
    }
    // The window is open whatever happens next, and its tab is recorded as an
    // agent's only when it is certainly this call's. A new tab in some other new
    // window may be the user's, opened with Command+N while this call ran, and
    // recording it would let an agent close it. So only the window Safari named,
    // when that window is new, counts as this call's, and its tab, which Safari
    // has not listed yet, is recorded when Safari reports it created. With no
    // such window nothing is recorded, and close_tab refuses the tab.
    if (reported !== null) awaitAgentWindowTab(reported, owner);
    throw new Error(
        "The browser opened a new window but didn't make clear which tab is in it, so no tab is "
        + "returned rather than a guess. Call tabs_context and look for the tab in a window of its own. "
        + "If close_tab later refuses that tab, ask the user to close the window."
    );
}

// How long a window tabs_create opened, but couldn't find the tab of, waits for
// Safari to report that tab created (`claimAgentWindowTab`).
const AGENT_WINDOW_TAB_WAIT_MS = 5000;

/** @type {Map<number, {until: number, owner: string}>} The windows waiting for their tab, until when, and for which server. */
const agentWindowsAwaitingTab = new Map();

/** @param {number} windowId @param {string} owner */
function awaitAgentWindowTab(windowId, owner) {
    agentWindowsAwaitingTab.set(windowId, { until: Date.now() + AGENT_WINDOW_TAB_WAIT_MS, owner });
}

// The server a tab created in `windowId` belongs to, when it is the one
// tabs_create opened the window for, else undefined. Only the first is: the
// window was opened with one tab, and a second may be the user's.
/** @param {number} windowId */
function claimAgentWindowTab(windowId) {
    const waiting = agentWindowsAwaitingTab.get(windowId);
    if (waiting === undefined) return undefined;
    agentWindowsAwaitingTab.delete(windowId);
    return Date.now() < waiting.until ? waiting.owner : undefined;
}

// Deadlined like the listing tabs_context makes, for the same reason.
async function listTabsForNewWindow() {
    try {
        return await withDeadline(browser.tabs.query({}), TAB_LISTING_TIMEOUT_MS);
    } catch (err) {
        if (!(err instanceof DeadlineExceeded)) throw err;
        throw permissionRequiredError(null);
    }
}

// A new tab goes into the agent's own window: the window of the tab the caller
// named, else of the tab this server pinned with select_tab. Only with neither
// does it go to Safari's front window, which is often the user's or another
// agent's, and that is what pushed every agent into opening a window of its own.
/** @param {TabsCreateParams} params @param {string} serverPort */
async function windowForNewTab(params, serverPort) {
    if (params.tabId !== undefined) {
        try {
            return (await withDeadline(browser.tabs.get(params.tabId), PERMISSION_DEADLINE_MS)).windowId;
        } catch (err) {
            // Parked behind Safari's dialog, as `getActiveTabId` treats it.
            if (err instanceof DeadlineExceeded) throw permissionRequiredError(null);
            // The front window instead would put the tab exactly where the
            // caller said not to, so a tab that's gone is theirs to hear about.
            if (await tabIsGone(params.tabId)) throw tabClosedError(params.tabId, false);
            throw err;
        }
    }
    const pin = await currentPin(serverPort);
    if (!pin) return undefined;
    try {
        return (await withDeadline(browser.tabs.get(pin.tabId), PERMISSION_DEADLINE_MS)).windowId;
    } catch {
        // Nothing was named, so a pin that can't be found falls back to the
        // front window, as a call with no pin does. The next call that needs the
        // pinned tab reports it.
        return undefined;
    }
}

// Two spellings of one address are the same page: Safari reports a tab opened
// on `https://example.com` as being on `https://example.com/`.
/** @param {string} a @param {string} b */
function sameAddress(a, b) {
    try {
        return new URL(a).href === new URL(b).href;
    } catch {
        return a === b;
    }
}

/** @typedef {{url?: string, newWindow?: boolean, tabId?: number}} TabsCreateParams */

/** @param {TabsCreateParams} params @param {string} serverPort */
async function handleTabsCreate(params, serverPort) {
    ensureNavigationAllowed(params.url);
    let created;
    if (params.newWindow === true) {
        created = await createTabInNewWindow(params.url, serverPort);
    } else {
        /** @type {chrome.tabs.CreateProperties} */
        const opts = {};
        if (params.url) opts.url = params.url;
        const windowId = await windowForNewTab(params, serverPort);
        if (windowId !== undefined) opts.windowId = windowId;
        created = await browser.tabs.create(opts);
    }
    // Recorded before the load, so a tab whose load fails, or a call that
    // fails after this, still leaves the agent able to close what it opened.
    recordAgentTab(created.id, serverPort);
    await groupAgentTab(/** @type {number} */ (created.id), serverPort);
    // A URL is waited for the way `navigate`'s goto waits for one. Safari creates
    // the tab before it gives the tab its URL and refuses access to a tab with
    // none, so a call made straight after this answered was told MCPSafari is not
    // allowed, on a site the user had granted. A tab closed while it loads is
    // described as created, and the next call on it reports `tab_closed`.
    const tab = params.url
        ? await waitForTabLoad(/** @type {number} */ (created.id), created).catch(() => created)
        : created;
    const url = tab.url || params.url;
    const access = params.url ? await confirmedAccessFields(tab.id, url) : tabAccessFields(url);
    // An address the caller asked for is theirs to be told back. One the browser
    // chose, the homepage of a tab opened with none, is described like any other
    // tab's. The title is the page's own either way.
    const reported = params.url ? redactUrlSecrets(params.url) : describeUrl(tab.url);
    // The title and access are the page the load ended on, which after a
    // redirect (a login wall, single sign-on, an upgrade to https) is not the
    // one asked for, so where it ended is said too, as any landing page is.
    const movedTo = params.url && tab.url && !sameAddress(tab.url, params.url) ? describeUrl(tab.url) : null;
    return {
        id: tab.id,
        ...(reported ? { url: reported } : {}),
        ...(movedTo ? { navigatedTo: movedTo } : {}),
        ...(access.access === "granted" ? { title: tab.title || "" } : {}),
        ...access,
        // Said only when it happened, so a server can tell an extension that
        // opened a window from an older one that ignored the request.
        ...(params.newWindow === true ? { newWindow: true } : {}),
    };
}

// A tab no agent opened is left open (see `agentTabs`), and the user is the one
// to ask, since only they know whether anything in it matters.
function tabNotOwnedError() {
    const error = new Error(
        "This tab wasn't opened with tabs_create, so it was left open: it may be one of the user's, "
        + "holding something they haven't saved. close_tab closes only tabs opened with tabs_create. "
        + "Ask the user to close this one if it should go."
    );
    error.code = "tab_not_owned";
    error.retryable = false;
    error.recoveryAction = "ask_user";
    return error;
}

// Another agent's tab is left to that agent while it is connected: it may be
// in the middle of using it. Once that agent has gone, the tab is no one's,
// and any agent may tidy it away.
/** @param {string} label */
function tabOfAnotherAgentError(label) {
    const error = new Error(
        `This tab was opened by another agent (${label}), which is still connected, so it was left open. `
        + "close_tab closes only the tabs this agent opened."
    );
    error.code = "tab_not_owned";
    error.retryable = false;
    error.recoveryAction = "inspect_error";
    return error;
}

/** @param {{tabId: number}} params @param {string} serverPort */
async function handleTabsClose(params, serverPort) {
    if (!agentTabs.has(params.tabId)) {
        // An agent's tab the user has closed is no longer in the record either,
        // and calling it theirs would be wrong as well as no help.
        if (await tabIsGone(params.tabId)) throw tabClosedError(params.tabId, false);
        throw tabNotOwnedError();
    }
    const owner = agentTabs.get(params.tabId);
    const ownerLabel = owner === serverPort ? null : connectedServerLabel(owner);
    if (ownerLabel) throw tabOfAnotherAgentError(ownerLabel);
    await browser.tabs.remove(params.tabId);
    forgetAgentTab(params.tabId);
    // Clear this server's pin if it was the tab closed. Another server's pin on
    // the same tab is left to say so itself the next time it is used.
    if (pinnedTabs.get(serverPort)?.tabId === params.tabId) {
        pinnedTabs.delete(serverPort);
        persistPinnedTabs();
    }
    return `Closed tab ${params.tabId}`;
}

// Selecting a tab is bookkeeping: it remembers which tab later calls mean, and
// optionally brings it forward. Neither reads the page, so neither needs access
// to it, and requiring it made the pin impossible on exactly the tab a caller
// most needs to pin, the one the user has yet to grant. The first call that does
// touch the page is gated as usual and reports `permission_required`.
//
// Nothing here probes, so nothing here raises Safari's dialog. The tab is looked
// up under a deadline for its window and to confirm it exists; a lookup that is
// parked on a dialog for some other tab does not stop the pin, which is only an
// id, but then there is no window to bring forward and no URL to describe.
/** @param {{tabId: number, bringToFront?: boolean}} params @param {string} serverPort */
async function handleSelectTab(params, serverPort) {
    const tabId = params.tabId;
    /** @type {chrome.tabs.Tab | null} */
    let tab = null;
    try {
        tab = await withDeadline(browser.tabs.get(tabId), PERMISSION_DEADLINE_MS);
    } catch (err) {
        // A tab that does not exist is the caller's mistake and must not be pinned.
        if (!(err instanceof DeadlineExceeded)) throw err;
    }

    if (tab && params.bringToFront !== false) {
        // Browser chrome, like `navigate`'s goto, and no more able to hang the
        // call than the lookup above: a deadline here skips the focus and no more.
        try {
            await withDeadline(browser.tabs.update(tabId, { active: true }), PERMISSION_DEADLINE_MS);
            // Firefox for Android has no windows to focus.
            if (browser.windows) {
                await withDeadline(browser.windows.update(tab.windowId, { focused: true }), PERMISSION_DEADLINE_MS);
            }
        } catch (err) {
            if (!(err instanceof DeadlineExceeded)) throw err;
        }
    }

    pinnedTabs.set(serverPort, { tabId, run: await serverRunFingerprint(serverPort) });
    persistPinnedTabs();

    const access = tabAccessFields(tab && tab.url);
    // Granted means the tab was found: no tab has no URL to grant.
    const shown = /** @type {chrome.tabs.Tab} */ (tab);
    return {
        id: tabId,
        ...(access.access === "granted" ? { url: redactUrlSecrets(shown.url), title: shown.title || "" } : {}),
        selected: true,
        ...access,
    };
}

// Safari's own pinned tabs (the ones fixed at the left of the tab bar, nothing to
// do with a server's `select_tab` pin) belong to every window of a profile, and
// Safari lists each one once per window, with the same id, the id of one window,
// and that window's active flag in every copy. So a pinned tab one window is showing also comes back as
// active from an active-tab query for any other window, ahead of the tab that
// window is showing. A window shows one tab, so an unpinned active tab is that
// one, and a pinned tab only when there is none.
/** @param {chrome.tabs.Tab[]} activeTabs */
function windowShowingTab(activeTabs) {
    return activeTabs.find((tab) => !tab.pinned) ?? activeTabs[0];
}

// The same copies in a full listing, which showed one tab several times over.
/** @param {chrome.tabs.Tab[]} tabs */
function uniqueTabs(tabs) {
    const seen = new Set();
    return tabs.filter((tab) => !seen.has(tab.id) && seen.add(tab.id));
}

function persistPinnedTabs() {
    writeStorage("session", { pinnedTabs: Object.fromEntries(pinnedTabs) });
}

/** @param {number | undefined} tabId @param {string} owner */
function recordAgentTab(tabId, owner) {
    if (!Number.isInteger(tabId) || agentTabs.has(/** @type {number} */ (tabId))) return;
    agentTabs.set(/** @type {number} */ (tabId), typeof owner === "string" ? owner : null);
    persistAgentTabs();
}

/** @param {number} tabId */
function forgetAgentTab(tabId) {
    if (agentTabs.delete(tabId)) persistAgentTabs();
}

function persistAgentTabs() {
    writeStorage("session", { agentTabs: [...agentTabs] });
}

async function restoreSessionState() {
    // Pins and agent tabs last one browser session: a tab id from an earlier
    // session could name one of the user's tabs.
    try {
        const data = await browser.storage.session.get(["pinnedTabs", "agentTabs"]);
        const pins = data.pinnedTabs && typeof data.pinnedTabs === "object" ? data.pinnedTabs : {};
        for (const [key, pin] of Object.entries(pins)) {
            if (pin && Number.isInteger(pin.tabId)) pinnedTabs.set(key, { tabId: pin.tabId, run: key });
        }
        const open = new Set((await browser.tabs.query({})).map((tab) => tab.id));
        // Pairs of tab and owner; a bare id is from before owners were kept.
        const stored = Array.isArray(data.agentTabs) ? data.agentTabs : [];
        for (const entry of stored) {
            const [tabId, owner] = Array.isArray(entry) ? entry : [entry, null];
            if (open.has(tabId)) agentTabs.set(tabId, typeof owner === "string" ? owner : null);
        }
    } catch (_) { /* nothing to restore */ }
    await Promise.all([loadGrantedOrigins(), loadSettings()]);
}

// Activating a tab does not mean it is still the one showing a moment later:
// the user can click another, and a capture or a native keystroke then reaches
// the wrong page. So the claim is checked against the window, which is the only
// thing that knows, right where the result is about to be relied on.
/** @param {number} tabId @param {number} windowId @param {string} purpose */
async function assertTabShowing(tabId, windowId, purpose) {
    const showing = await withPermissionDeadline(
        browser.tabs.query({ active: true, windowId }),
        tabId
    );
    if (windowShowingTab(showing)?.id === tabId) return;
    const error = new Error(
        `The tab is no longer the one showing in its window (another tab was activated), so ${purpose} `
        + "would have reached the wrong page. Retry the call."
    );
    error.code = "tab_not_showing";
    error.retryable = true;
    error.recoveryAction = "retry";
    throw error;
}

const SCREENSHOT_TOP_FRAME_ONLY =
    "Screenshot crops the top-level viewport, and this element is inside an iframe, " +
    "so its position does not map onto the captured image. Capture without uid or selector.";

// Every uid the call names counts, a drag's `toUid` as well. Native input asks
// the top frame alone, so a drag that named an iframe only by its far end went
// there and failed as `stale_uid`, a uid the top frame never minted. Ends in two
// frames get the refusal a synthetic drag between them does.
/** @param {ContentActionParams} params @param {string} reason */
function requireTopFrameTarget(params, reason) {
    const frame = frameOfTarget(params);
    if (frame) {
        const error = new Error(reason);
        error.code = "invalid_input";
        error.recoveryAction = "fix_input";
        throw error;
    }
}

// When the page refuses native input because Safari's own controls hold the
// keyboard, the server can move it into the page through Accessibility, but
// only once it has confirmed that the window in front is this tab's. The
// refusal carries what it confirms against: the window's frame, the tab's
// title, which Safari shows as the window's, and a digest of the tab's address
// without its fragment, so a secret in the address never crosses the bridge.
// An older server ignores them.
