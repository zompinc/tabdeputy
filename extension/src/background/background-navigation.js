"use strict";

// navigate, and waiting for the load it starts.

// --- Navigation Handler ---------------------------------------------

/** @param {{ tabId: number, action?: string, url?: string }} params */
async function handleNavigate(params) {
    const tabId = params.tabId;
    const action = params.action || "goto";
    // Before anything else, so a refused tab is left exactly as it was.
    if (action === "goto" || action === "reload") await ensureTabNavigable(tabId);
    // Best effort, and deliberately not gated on access to the page being left.
    // This only tells a real navigation from a same-document one, and
    // `waitForTabLoad` already reads it as `beforeTab?.url || ""`. Requiring a
    // grant here would take away the one move that gets a caller off a page
    // they cannot use, and leaving it unbounded spent the bridge timeout on it.
    const beforeTab = await withDeadline(browser.tabs.get(tabId), PERMISSION_DEADLINE_MS)
        .catch(() => null);

    let message;
    let tab;
    switch (action) {
        case "goto":
            if (!params.url) throw new Error("URL required for 'goto' action");
            ensureNavigationAllowed(params.url);
            const gotoComplete = waitForTabLoad(tabId, beforeTab);
            await browser.tabs.update(tabId, { url: params.url });
            tab = await gotoComplete;
            message = "Navigated to";
            break;

        // Going back or forward is a script run inside the page, so it parks
        // on Safari's dialog like any other page-touching call and is gated
        // like one. Before the load wait is armed, so a refusal leaves no
        // listener.
        case "back":
            await ensureTabAccess(tabId);
            const backComplete = waitForTabLoad(tabId, beforeTab);
            await browser.scripting.executeScript({
                target: { tabId },
                func: () => history.back(),
            });
            tab = await backComplete;
            message = "Navigated back to";
            break;

        case "forward":
            await ensureTabAccess(tabId);
            const forwardComplete = waitForTabLoad(tabId, beforeTab);
            await browser.scripting.executeScript({
                target: { tabId },
                func: () => history.forward(),
            });
            tab = await forwardComplete;
            message = "Navigated forward to";
            break;

        case "reload":
            const reloadComplete = waitForTabLoad(tabId, beforeTab);
            await browser.tabs.reload(tabId);
            tab = await reloadComplete;
            message = "Reloaded";
            break;

        default:
            throw new Error(`Unknown navigation action: ${action}`);
    }

    // Return tab info so the caller knows where they landed
    tab = tab || (await browser.tabs.get(tabId));
    return `${message} ${describeLanding(tab)}`;
}

// `goto` and `reload` go through the tabs API and need no access to the page,
// but they still throw away whatever is in it. So they work on a granted tab,
// and on a tab an agent opened, which may have been redirected somewhere not
// allowed and needs a way back. A tab the user opened on a site they never
// allowed may hold work they haven't saved, and the agent was never let near it.
/** @param {number} tabId */
async function ensureTabNavigable(tabId) {
    if (agentTabs.has(tabId)) return;
    await ensureTabAccess(tabId);
}

// Where a tab ended up, as the tools say it. A site that has been granted gets
// its URL, with the secrets redacted, and its title. Any other gets its origin
// and neither, the line a tab listing draws: `reload` and `goto` run on an
// agent's tabs wherever they are, and a redirect or a back/forward can land somewhere nobody
// named, so the landing page's own address and title are not for the caller.
/** @param {chrome.tabs.Tab} tab */
function describeLanding(tab) {
    if (siteIsGranted(tab.url)) return `${redactUrlSecrets(tab.url)} (${tab.title || ""})`;
    const origin = originOfUrl(tab.url);
    return `${origin ? `${origin} ` : ""}(URL and title withheld: the user hasn't allowed tabdeputy on this site)`;
}

// How long a page load is given to finish, for `navigate` and for the load an
// interaction starts. Well under the server's 30-second bridge timeout, which
// the dispatch before it and the settling after it also have to fit inside.
const LOAD_TIMEOUT_MS = 15_000;

// How long after an interaction is dispatched we watch for it to start a page
// load before concluding it did not. A click on a link or a form submit begins
// its navigation in the same task as the event, and Safari reports the load to
// the extension within a few tens of milliseconds, so this is a generous
// margin for that report rather than a guess at page speed. It is also the
// latency every click, key press and form change pays when it navigates
// nowhere, which is why it is not longer. A navigation the page starts later
// than this, from a timer or after a fetch, is not waited for here; a `wait`
// that is pending when it begins survives it instead (`waitAcrossNavigations`).
const NAVIGATION_START_WINDOW_MS = 400;

// --- Interactions that start a load ---------------------------------

// Runs an interaction and, if it starts a navigation in this tab, answers only
// once that navigation has finished. Without this the interaction answered the
// moment its event was dispatched: the next read saw the page being left, and a
// `wait` sent straight after was torn down with that page and could only end by
// riding out the server's 30-second bridge timeout.
//
// The load watcher is armed before the action runs, because a link can start
// loading before the content script has finished replying and a missed event is
// not replayed. Its no-navigation countdown starts when the action returns
// instead, so a slow dispatch (a frame search, a permission probe) does not use
// up the window.
/**
 * @param {string} action
 * @param {ContentActionParams} params
 * @param {(action: string, params: ContentActionParams) => Promise<unknown>} [dispatch]
 */
async function dispatchAndSettle(action, params, dispatch = dispatchToContent) {
    const watch = await armSettle(params.tabId);
    let result;
    /** @type {Error | null} */
    let replyLost = null;
    try {
        result = await dispatch(action, params);
    } catch (err) {
        // The action's own failure is the answer. The watcher still has to
        // be let go, and nothing is left to read what it settles with.
        if (/** @type {Error} */ (err).code !== REPLY_LOST_CODE) {
            watch.abandon();
            throw err;
        }
        replyLost = /** @type {Error} */ (err);
    }
    return watch.finish(action, result, replyLost);
}

// The watch `dispatchAndSettle` keeps around one interaction, armed before it
// runs. Firefox's trusted input arms it in one request and finishes it in
// another, with the server's real input in between (background-native.js).
/** @param {number} tabId */
async function armSettle(tabId) {
    // Before the tab is read, so a tab that has not been granted is refused as
    // `permission_required` here instead of spending the read's deadline first.
    await ensureTabAccess(tabId);
    // Best effort, as in `handleNavigate`: it only tells a navigation from none.
    const beforeTab = await withDeadline(browser.tabs.get(tabId), PERMISSION_DEADLINE_MS)
        .catch(() => null);

    /** @type {() => void} */
    let actionReturned;
    /** @type {Promise<void>} */
    const returned = new Promise((resolve) => { actionReturned = resolve; });
    const settled = waitForTabLoad(tabId, beforeTab, LOAD_TIMEOUT_MS, NAVIGATION_START_WINDOW_MS, returned);
    // Separate from the settle above because it also has to see a load that
    // lands on the address the tab was already at, which the settle reports
    // only as a tab.
    const loadWatch = watchForLoadStart(tabId);

    return {
        abandon() {
            actionReturned();
            settled.catch(() => {});
            loadWatch.stop();
        },
        /**
         * @param {string} action
         * @param {unknown} result
         * @param {Error | null} [replyLost]
         */
        async finish(action, result, replyLost = null) {
            actionReturned();
            try {
                // The click has happened by now, so nothing about waiting for
                // its load may turn it into a failure: a tab that closed
                // itself, or a final read that never returned, only costs the
                // report of where the page went.
                const afterTab = await withDeadline(settled, LOAD_TIMEOUT_MS + PERMISSION_PROBE_TIMEOUT_MS)
                    .catch(() => null);
                if (replyLost) return resolveLostReply(replyLost, action, beforeTab, afterTab, loadWatch.sawLoad());
                return withNavigationNote(result, beforeTab, afterTab);
            } finally {
                loadWatch.stop();
            }
        },
    };
}

// The page went away without answering. That is what an interaction that
// navigates looks like from here, so the tab decides which it was. If the tab
// started a load the interaction did its job and the page it ran in was
// replaced, which is the ordinary navigating click: report where it landed, with
// no result of its own to add because the page that held it is gone. If nothing
// loaded, the document vanished for some other reason, and what the interaction
// did is unknown. That is the error, and it is not sent again.
/**
 * @param {Error} replyLost
 * @param {string} action
 * @param {chrome.tabs.Tab | null} beforeTab
 * @param {chrome.tabs.Tab | null} afterTab
 * @param {boolean} sawLoad
 */
function resolveLostReply(replyLost, action, beforeTab, afterTab, sawLoad) {
    const moved = sawLoad || Boolean(beforeTab && afterTab && afterTab.url && afterTab.url !== beforeTab.url);
    if (!moved) throw replyLost;

    const dispatched = `The ${action} was dispatched and the page navigated before it could report a result.`;
    return afterTab && afterTab.url ? `${dispatched}\n${landingNote(afterTab)}` : dispatched;
}

/** @param {chrome.tabs.Tab} tab */
function landingNote(tab) {
    const unfinished = tab.status === "loading" ? "; it was still loading" : "";
    return `Page navigated to ${describeLanding(tab)}${unfinished}`;
}

// A string result gets a trailing line, which is how the tools already add
// asides, and reaches the client as text. An object result gets a field.
/**
 * @param {unknown} result
 * @param {chrome.tabs.Tab | null} beforeTab
 * @param {chrome.tabs.Tab | null} afterTab
 */
function withNavigationNote(result, beforeTab, afterTab) {
    if (!beforeTab || !afterTab || !afterTab.url || afterTab.url === beforeTab.url) return result;

    if (typeof result === "string") return `${result}\n${landingNote(afterTab)}`;
    if (result && typeof result === "object" && !Array.isArray(result)) {
        return { ...result, navigatedTo: describeUrl(afterTab.url) };
    }
    return result;
}

// --- Waiting through a navigation -----------------------------------

// The content script's `wait` polls inside one document. When that document is
// replaced, the poll and the reply to the request go with it, so nothing ever
// answers and the call ends at the bridge timeout, reported as a bridge
// failure for a page that loaded fine. This races the content script against
// the tab starting a load. If the load wins, the abandoned poll is dropped, the
// load is awaited, and the wait is sent again to whatever document it produced
// with the time that is left, so a navigation started by the page's own script
// is covered as well as one the agent started.
//
// `send` takes the params to use, which differ only in their remaining time.
/**
 * @param {ContentActionParams} params
 * @param {(params: ContentActionParams) => Promise<unknown>} send
 */
async function waitAcrossNavigations(params, send) {
    const tabId = params.tabId;
    // The same budget the content script reads: `seconds` is a sleep, anything
    // else a poll with a timeout.
    const budgetMs = (params.seconds ? params.seconds : (params.timeout || 10)) * 1000;
    const deadline = Date.now() + budgetMs;
    let current = params;

    for (;;) {
        const watcher = watchForLoadStart(tabId);
        /** @type {{ value?: unknown, error?: Error, navigated?: boolean }} */
        let outcome;
        try {
            outcome = await Promise.race([
                send(current).then((value) => ({ value }), (error) => ({ error })),
                watcher.started,
            ]);
        } finally {
            watcher.stop();
        }

        if (outcome.error) {
            // A tool error is the content script's own answer, `wait_timeout`
            // included. What is left is the transport failing, and that only
            // means the document went away if a load explains it. A lost reply
            // is the transport failing in just that way, and unlike a click a
            // wait changes nothing, so asking again is safe.
            if (typeof outcome.error.code === "string" && outcome.error.code !== REPLY_LOST_CODE) {
                throw outcome.error;
            }
            if (!watcher.sawLoad() && !(await tabIsLoading(tabId))) throw outcome.error;
        } else if ("value" in outcome) {
            // A sleep resumed after a navigation was asked for the time left,
            // and says so; the caller asked for all of it.
            return params.seconds && current !== params ? sleptMessage(params.seconds) : outcome.value;
        }

        await waitForLoadComplete(tabId, deadline - Date.now());
        const remainingMs = deadline - Date.now();
        // A sleep waits for nothing, so there is nothing for it to time out on:
        // when the navigation uses up the time, the time has been waited.
        if (remainingMs <= 0) {
            if (params.seconds) return sleptMessage(params.seconds);
            throw waitInterruptedError(params);
        }
        current = params.seconds
            ? { ...params, seconds: remainingMs / 1000, timeout: remainingMs / 1000 }
            : { ...params, timeout: remainingMs / 1000 };
    }
}

// What the content script says when a sleep ends (`waitFor` in content-io.js).
/** @param {number} seconds */
function sleptMessage(seconds) {
    return `Waited ${seconds} seconds`;
}

// What a wait for a selector or text is looking for, as the content script
// names it in its timeout (`waitFor` in content-io.js).
/** @param {ContentActionParams} params */
function waitTarget(params) {
    return params.selector ? `selector: ${params.selector}` : `text: "${params.text}"`;
}

// What the content script would have said for the same wait that ran out,
// with the reason it ran out added, since the page it started on is gone.
// Only a wait for a selector or text can run out: a sleep is never interrupted
// into this.
/** @param {ContentActionParams} params */
function waitInterruptedError(params) {
    const error = new Error(
        `Timeout waiting for ${waitTarget(params)} (the page navigated while waiting and the time ran out on the new page)`
    );
    error.code = "wait_timeout";
    error.retryable = true;
    error.recoveryAction = "retry";
    return error;
}

// Resolves `started` when the tab begins loading, which is the first thing a
// navigation does and happens before the old document is torn down. Top frame
// only: `tabs.onUpdated` reports the tab, and a subframe's load is not a
// replacement of the document a `wait` is polling.
/** @param {number} tabId */
function watchForLoadStart(tabId) {
    let seen = false;
    /** @type {(value: { navigated: boolean }) => void} */
    let notify;
    /** @type {Promise<{ navigated: boolean }>} */
    const started = new Promise((resolve) => { notify = resolve; });
    /**
     * @param {number} updatedTabId
     * @param {chrome.tabs.OnUpdatedInfo} changeInfo
     */
    const onUpdated = (updatedTabId, changeInfo) => {
        if (updatedTabId !== tabId || changeInfo.status !== "loading") return;
        seen = true;
        notify({ navigated: true });
    };
    browser.tabs.onUpdated.addListener(onUpdated);
    return {
        started,
        sawLoad: () => seen,
        stop: () => browser.tabs.onUpdated.removeListener(onUpdated),
    };
}

/** @param {number} tabId */
async function tabIsLoading(tabId) {
    try {
        return (await browser.tabs.get(tabId)).status === "loading";
    } catch (err) {
        return false;
    }
}

// Resolves once the tab's load is over, or at the timeout. The tab is read as
// well as listened to, because the load can finish between the event that sent
// us here and the listener going up.
/**
 * @param {number} tabId
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
function waitForLoadComplete(tabId, timeoutMs) {
    return new Promise((resolve) => {
        const finish = () => {
            clearTimeout(timer);
            browser.tabs.onUpdated.removeListener(onUpdated);
            resolve();
        };
        // A complete the tab itself contradicts is the page being left, as
        // Firefox for Android reports it (see `waitForTabLoad`).
        /**
         * @param {number} updatedTabId
         * @param {chrome.tabs.OnUpdatedInfo} changeInfo
         */
        const onUpdated = (updatedTabId, changeInfo) => {
            if (updatedTabId !== tabId || changeInfo.status !== "complete") return;
            browser.tabs.get(tabId).then((tab) => { if (tab.status !== "loading") finish(); }, finish);
        };
        const timer = setTimeout(finish, Math.max(0, timeoutMs));
        browser.tabs.onUpdated.addListener(onUpdated);
        browser.tabs.get(tabId).then((tab) => { if (tab.status !== "loading") finish(); }, finish);
    });
}

// `noNavigationClock`, when given, is a promise that starts the no-navigation
// countdown by resolving; without it the countdown starts now. `navigate`
// acts right after arming the watcher and wants the latter.
/**
 * @param {number} tabId
 * @param {chrome.tabs.Tab | null | undefined} beforeTab
 * @param {number} [timeoutMs]
 * @param {number} [noNavigationTimeoutMs]
 * @param {Promise<unknown> | null} [noNavigationClock]
 * @returns {Promise<chrome.tabs.Tab>}
 */
async function waitForTabLoad(
    tabId,
    beforeTab,
    timeoutMs = LOAD_TIMEOUT_MS,
    noNavigationTimeoutMs = 1500,
    noNavigationClock = null
) {
    const beforeUrl = beforeTab?.url || "";
    let sawNavigation = false;
    let loadStarted = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let sameDocumentTimer;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let noNavigationTimer;
    // The tab as the last update described it, for when it cannot be read.
    let lastSeen = beforeTab ? { ...beforeTab } : null;

    return new Promise((resolve, reject) => {
        let settled = false;

        const cleanup = () => {
            browser.tabs.onUpdated.removeListener(onUpdated);
            clearTimeout(timer);
            clearTimeout(noNavigationTimer);
            clearTimeout(sameDocumentTimer);
        };

        // `unlessLoading` is for a "complete" event, which is believed only if
        // the tab agrees. Firefox for Android reports the page being left as
        // loading and then complete the moment a navigation starts, while the
        // tab itself still says loading; the new page's own complete follows.
        const settle = async ({ unlessLoading = false } = {}) => {
            if (settled) return;
            let tab;
            let error;
            try {
                // On an origin Safari has not decided, this read parks on the
                // permission dialog like every other call that touches the tab,
                // and the whole request then rode the bridge timeout. The load
                // is over by now, so the updates already said what the tab
                // became; a read that does not come back is answered from those.
                tab = await withDeadline(browser.tabs.get(tabId), PERMISSION_PROBE_TIMEOUT_MS);
            } catch (err) {
                error = err;
            }
            if (settled || (unlessLoading && tab?.status === "loading")) return;
            settled = true;
            cleanup();
            if (tab) resolve(tab);
            else if (!(error instanceof DeadlineExceeded)) reject(error);
            // Nothing was ever seen of this tab, so there is nothing to
            // answer from: the dialog is the reason, as everywhere else.
            else if (lastSeen) resolve(lastSeen);
            else reject(permissionRequiredError(null));
        };

        const settleIfSameDocument = () => {
            clearTimeout(sameDocumentTimer);
            sameDocumentTimer = setTimeout(settle, 500);
        };

        /**
         * @param {number} updatedTabId
         * @param {chrome.tabs.OnUpdatedInfo} changeInfo
         * @param {chrome.tabs.Tab} tab
         */
        const onUpdated = (updatedTabId, changeInfo, tab) => {
            if (updatedTabId !== tabId) return;
            if (tab) lastSeen = { ...tab };

            if (changeInfo.status === "loading") {
                sawNavigation = true;
                loadStarted = true;
                clearTimeout(sameDocumentTimer);
            }

            if (changeInfo.url && changeInfo.url !== beforeUrl) {
                sawNavigation = true;
                if (!loadStarted) {
                    settleIfSameDocument();
                }
            }

            if (changeInfo.status === "complete" && (sawNavigation || (tab.url || "") !== beforeUrl)) {
                settle({ unlessLoading: true });
            }
        };

        const timer = setTimeout(settle, timeoutMs);
        const startNoNavigationCountdown = () => {
            if (settled) return;
            noNavigationTimer = setTimeout(() => {
                if (!sawNavigation) {
                    settle();
                }
            }, noNavigationTimeoutMs);
        };
        if (noNavigationClock) noNavigationClock.then(startNoNavigationCountdown);
        else startNoNavigationCountdown();
        browser.tabs.onUpdated.addListener(onUpdated);
    });
}

