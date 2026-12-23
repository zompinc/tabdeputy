/**
 * Pop-ups a tool click leads to. A synthetic click carries no user activation,
 * so the browser's pop-up blocker stops the window.open it leads to and the
 * page's call returns null, while the click reports success.
 *
 * Runs in the page's world, where the page calls window.open. A call the
 * browser blocked is announced to the content script, which opens it again
 * from its own world while a tool click is in progress (content-input.ts).
 * Chromium lets a content script open a pop-up, and the window has the page
 * as its opener, so a page that talks to its pop-up keeps working; the page's
 * call then gets that window, found by its name. Firefox blocks the content
 * script too, and the click says so.
 *
 * A call with noopener or noreferrer returns null whether or not a window
 * opened, so it is left alone: opening it again could open it twice.
 */
(() => {
    if (window.__mcpPopupInterceptorLoaded) return;
    window.__mcpPopupInterceptorLoaded = true;

    // The same name is in content-input.ts.
    const POPUP_BLOCKED = "tabdeputyPopupBlocked";
    const nativeOpen = window.open;

    window.open = function (this: unknown, ...args: Parameters<typeof window.open>) {
        const opened = nativeOpen.apply(this, args);
        const [url, target, features] = args;
        if (opened || /\bno(opener|referrer)\b/i.test(String(features ?? ""))) return opened;

        // A window the content script opens needs a name for this call to
        // find it by. The page's own name is kept; a new window gets one.
        const asked = target == null ? "" : String(target);
        const fresh = asked === "" || asked.toLowerCase() === "_blank";
        const name = fresh ? `tabdeputy-popup-${Math.random().toString(36).slice(2)}` : asked;
        const announced = new CustomEvent(POPUP_BLOCKED, {
            cancelable: true,
            detail: JSON.stringify({ url: url == null ? "" : String(url), name, features: features == null ? "" : String(features) }),
        });
        // Cancelled means the content script opened it.
        if (window.dispatchEvent(announced)) return opened;
        // A window by that name exists now, so this finds it and opens nothing.
        const reopened = nativeOpen.call(window, "", name);
        if (reopened && fresh) {
            try {
                reopened.name = "";
            } catch (_) { /* gone cross-origin already: it keeps the name */ }
        }
        return reopened;
    };
})();
