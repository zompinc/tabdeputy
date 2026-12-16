"use strict";

// Each agent's tabs in a tab group named after it, so the user can see at a
// glance which tabs are whose, and collapse or close an agent's work at once.
//
// Nothing is kept here: the group for a tab is found again each time by its
// title in the tab's window, so a group the user renamed or dissolved is simply
// made again, and a restarted service worker loses nothing. Grouping is a
// courtesy: a browser without the API, or any failure, leaves the tab where it
// is and the call that opened it unaffected.

const GROUP_COLORS = ["blue", "cyan", "green", "orange", "pink", "purple", "red", "yellow"];
const GROUP_DEADLINE_MS = 2000;

function groupsSupported() {
    return typeof browser.tabs.group === "function"
        && typeof browser.tabGroups?.query === "function"
        && typeof browser.tabGroups?.update === "function";
}

// The same agent gets the same color in every window.
/** @param {string} label */
function groupColor(label) {
    let hash = 0;
    for (const ch of label) hash = (hash * 31 + /** @type {number} */ (ch.codePointAt(0))) >>> 0;
    return GROUP_COLORS[hash % GROUP_COLORS.length];
}

/** @param {number} tabId @param {string} owner */
async function groupAgentTab(tabId, owner) {
    const label = connectedServerLabel(owner);
    if (!label || !groupsSupported()) return;
    try {
        await withDeadline((async () => {
            const tab = await browser.tabs.get(tabId);
            const [existing] = await browser.tabGroups.query({ windowId: tab.windowId, title: label });
            if (existing) {
                await browser.tabs.group({ groupId: existing.id, tabIds: [tabId] });
                return;
            }
            const groupId = await browser.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
            // The API's color type is an enum, which plain JavaScript can't name.
            await browser.tabGroups.update(groupId, { title: label, color: /** @type {any} */ (groupColor(label)) });
        })(), GROUP_DEADLINE_MS);
    } catch (_) { /* the tab stays ungrouped */ }
}
