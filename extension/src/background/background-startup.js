"use strict";

// Resolving the tab a call means, browser event listeners, the popup's
// messages, and startup. Loaded last because this is the file that runs things.
// Adapted from MCPSafari's background.js.

// The tab this server pinned with select_tab, else the tab the user is looking
// at. A pinned tab that is gone is an error the caller has to hear about:
// falling back to the user's tab would act on a page nobody chose.
async function getActiveTabId(serverKey) {
    const pin = await currentPin(serverKey);
    if (pin) {
        try {
            const tab = await withDeadline(browser.tabs.get(pin.tabId), TAB_LISTING_TIMEOUT_MS);
            return tab.id;
        } catch (err) {
            if (await tabIsGone(pin.tabId)) {
                pinnedTabs.delete(serverKey);
                persistPinnedTabs();
                throw tabClosedError(pin.tabId);
            }
            throw err;
        }
    }
    return userActiveTabId();
}

async function userActiveTabId() {
    const tabs = await withDeadline(
        browser.tabs.query({ active: true, lastFocusedWindow: true }),
        TAB_LISTING_TIMEOUT_MS,
    );
    if (tabs.length === 0) throw new Error("No active tab found");
    return windowShowingTab(tabs).id;
}

browser.tabs.onRemoved.addListener((tabId) => {
    tabsAwaitingAccess.delete(tabId);
    pageVisibilityReports.delete(tabId);
    forgetAgentTab(tabId);
});

browser.tabs.onCreated.addListener((tab) => {
    sessionRestored.then(() => {
        const owner = tab ? claimAgentWindowTab(tab.windowId) : undefined;
        if (owner !== undefined) {
            recordAgentTab(tab.id, owner);
            groupAgentTab(tab.id, owner);
        }
    });
});

// The site that was waiting isn't this tab's any more.
browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.url) clearAwaitingAccess(tabId);
});

browser.permissions.onAdded.addListener(async () => {
    await recordExpectedGrants();
    await loadGrantedOrigins();
    await clearAwaitingGranted();
});
// A grant the user takes back in the browser's own settings is forgotten here
// too, so turning it on again there doesn't quietly restore it.
browser.permissions.onRemoved.addListener(async (removed) => {
    const origins = removed?.origins ?? [];
    if (origins.length > 0) {
        const chosen = await chosenGrants();
        const kept = chosen.filter((pattern) => !origins.includes(pattern));
        if (kept.length !== chosen.length) await setChosenGrants(kept);
        // A site with passwords allowed while every site was allowed loses its
        // permission with it; its record goes too, so granting every site
        // again later doesn't bring it back without the warning.
        const sensitive = await chosenSensitiveGrants();
        const keptSensitive = [];
        for (const pattern of sensitive) {
            if (origins.includes(pattern)) continue;
            if (await browser.permissions.contains({ origins: [pattern] })) keptSensitive.push(pattern);
        }
        if (keptSensitive.length !== sensitive.length) await setChosenSensitiveGrants(keptSensitive);
    }
    await loadGrantedOrigins();
});

browser.storage.onChanged.addListener(async (changes, area) => {
    // A site allowed from the command line until the browser restarts, or
    // removed again in the options page.
    if (area === "session" && changes[SESSION_GRANTS_KEY]) {
        await loadGrantedOrigins();
        await clearAwaitingGranted();
        return;
    }
    if (area !== "local") return;
    loadSettings();
    if (changes[USER_GRANTS_KEY]) {
        const before = /** @type {string[]} */ (changes[USER_GRANTS_KEY].oldValue ?? []);
        const after = /** @type {string[]} */ (changes[USER_GRANTS_KEY].newValue ?? []);
        const dropped = before.filter((pattern) => !after.includes(pattern));
        if (dropped.length > 0) await forgetExpectedGrants(dropped);
        await loadGrantedOrigins();
        await clearAwaitingGranted();
    } else if (changes[SENSITIVE_GRANTS_KEY]) {
        const before = /** @type {string[]} */ (changes[SENSITIVE_GRANTS_KEY].oldValue ?? []);
        const after = /** @type {string[]} */ (changes[SENSITIVE_GRANTS_KEY].newValue ?? []);
        const dropped = before.filter((pattern) => !after.includes(pattern));
        if (dropped.length > 0) await forgetExpectedGrants(dropped);
        await loadGrantedOrigins();
        await clearAwaitingGranted();
    }
});

// --- The popup -------------------------------------------------------------

// Only the extension's own pages may ask these. A content script can message
// the background from any page, and has no business reading which agents are
// connected or cutting them off.
// Compared without regard to case: Safari may write the extension's host in
// another case in a sender's URL than `getURL` does.
function fromExtensionPage(sender) {
    if (!sender || typeof sender.url !== "string") return false;
    return sender.url.toLowerCase().startsWith(browser.runtime.getURL("").toLowerCase());
}

// What the popup shows for the tab in front: its site and whether it is granted.
async function describeActiveTab() {
    const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab) return { origin: null, granted: false, restricted: false, awaiting: false };
    // Opening the popup grants activeTab, so the URL is known here even for an
    // ungranted site. That temporary grant is never treated as the user's.
    return {
        tabId: tab.id,
        pattern: originOfUrl(tab.url) ? patternForOrigin(originOfUrl(tab.url)) : null,
        origin: originOfUrl(tab.url),
        granted: originGranted(originOfUrl(tab.url)),
        sensitive: isSensitiveOrigin(originOfUrl(tab.url)),
        https: /^https:/i.test(tab.url ?? ""),
        restricted: isRestrictedUrl(tab.url) || !/^https?:/i.test(tab.url ?? ""),
        awaiting: tabsAwaitingAccess.has(tab.id),
    };
}

// Answers with what `work` resolves to, or with `{ error }` when it fails, so
// a page never waits on a reply that isn't coming. Safari 17 loses a reply
// sent through `sendResponse` after `return true` from this listener (one
// added later from the console got through), but takes a returned Promise;
// Chromium takes only `sendResponse`.
function answerWith(work, sendResponse) {
    const reply = Promise.resolve()
        .then(work)
        .catch((err) => ({ error: String(err?.message ?? err) }));
    if (IS_SAFARI) return reply;
    reply.then(sendResponse);
    return true;
}

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message !== "object") return false;
    if (message.type === "contentReady") return false;
    if (!fromExtensionPage(sender)) return false;
    switch (message.type) {
        case "getState":
            // Reloaded first: the popup asks right after recording a grant, and
            // the reload that the storage change starts may not have finished,
            // which left the site showing "not allowed" until a second click.
            return answerWith(async () => {
                await loadGrantedOrigins();
                const activeTab = await describeActiveTab();
                return { ...bridgeState(), activeTab, allSitesGranted };
            }, sendResponse);
        case "getServeSettings":
            return answerWith(serveSettings, sendResponse);
        case "expectGrants":
            return answerWith(async () => {
                await expectGrants(Array.isArray(message.origins) ? message.origins : [], message.sensitive === true);
                return { ok: true };
            }, sendResponse);
        case "forgetExpectedGrants":
            return answerWith(async () => {
                await forgetExpectedGrants(Array.isArray(message.origins) ? message.origins : []);
                return { ok: true };
            }, sendResponse);
        case "getGrants":
            return answerWith(async () => {
                const [grants, session, chosen, sensitive] = await Promise.all([
                    effectiveGrants(),
                    sessionGrants(),
                    chosenGrants(),
                    effectiveSensitiveGrants(),
                ]);
                return { grants, sensitive, sessionOnly: session.filter((p) => !chosen.includes(p)) };
            }, sendResponse);
        case "getCliGrants":
            return answerWith(async () => ({ enabled: await cliGrantsEnabled() }), sendResponse);
        case "setCliPin":
            return answerWith(
                () => setCliPin(typeof message.pin === "string" ? message.pin : null).then(
                    () => ({ ok: true }),
                    (err) => ({ ok: false, error: err.message }),
                ),
                sendResponse,
            );
        case "reconnect":
            return answerWith(async () => {
                await reconnectToHost();
                return { ok: true };
            }, sendResponse);
        case "setServeSettings":
            return answerWith(async () => {
                await setServeSettings(message);
                return { ok: true };
            }, sendResponse);
        case "disconnectAll":
            return answerWith(() => {
                disconnectFromHost("Disconnected from the popup. Agents can't use this browser until you reconnect.");
                return { ok: true };
            }, sendResponse);
        default:
            return false;
    }
});

// --- Startup ---------------------------------------------------------------

const RECONNECT_ALARM = "tabdeputy-reconnect";

browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === RECONNECT_ALARM) connectToHost();
});
browser.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });

const sessionRestored = restoreSessionState();
sessionRestored.then(() => connectToHost());
