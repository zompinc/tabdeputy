/**
 * MCPSafari Content Script
 *
 * Loaded last. Routes one bridge action to the handler that owns it and
 * answers the background script.
 */

(() => {
    const mcp = window.__tabdeputy;
    if (!mcp || mcp.loaded.has("dispatch")) return;
    mcp.loaded.add("dispatch");
    const { addFileChunk, clickElement, discardFiles, dragElement, dropFile, elementRect, findElements, formInput, getConsoleMessages, getNetworkRequests, getPageText, handleDialog, hoverElement, nativeKeyCheck, nativePointerCheck, nativePointerPoints, prepareNativeInput, prepareNativeKey, pressKey, readPage, scrollPage, selectOption, setFrameId, stageFiles, startTrace, stopTrace, takeSnapshot, typeText, uploadFile, waitFor } = mcp;

    // --- Message Handler ---------------------------------------------

    // Whether this document is on `origin`. A page served with a CSP sandbox
    // has an opaque origin, and its address says which site it is. A sandboxed
    // blank frame has neither, and its content is the frame's that made it,
    // which the background has already checked.
    /** @param {string} origin */
    function onSite(origin) {
        if (location.origin !== "null") return location.origin === origin;
        let fromAddress = "null";
        try {
            fromAddress = new URL(location.href).origin;
        } catch {
            // Not an address: nothing to compare.
        }
        return fromAddress === "null" || fromAddress === origin;
    }

    browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
        // Only handle messages meant for content scripts
        if (!message || !message.action) return false;

        // The background checked this document's site before sending, and
        // the page may have navigated since. A message meant for another
        // origin is refused before anything runs.
        if (message.expectOrigin && !onSite(message.expectOrigin)) {
            sendResponse({
                data: null,
                error: "The page changed to another site before tabdeputy could act, so nothing was done. Check where the tab is now, then try again.",
                errorCode: "page_changed",
                retryable: true,
                recoveryAction: "retry",
                pageVisibility: document.visibilityState,
            });
            return false;
        }

        if (typeof message.frameId === "number") setFrameId(message.frameId);

        // Every reply says whether the page was showing when it answered, read
        // as it answers, so a result can say so without another round trip.
        // Any frame will do: a document is hidden exactly when its top-level
        // page is.
        handleAction(message.action, message.params || {})
            .then((data) => sendResponse({ data, error: null, pageVisibility: document.visibilityState }))
            .catch((err) => sendResponse({
                data: null,
                error: String(err.message || err),
                errorCode: typeof err.code === "string" ? err.code : "extension_error",
                retryable: err.retryable === true,
                recoveryAction: typeof err.recoveryAction === "string"
                    ? err.recoveryAction
                    : "inspect_error",
                pageVisibility: document.visibilityState,
            }));

        return true; // async response
    });

    // Safari only injects content scripts into origins the user has already
    // granted, so a top-frame ready ping lets the background learn access
    // passively without probing (which would trigger a permission dialog on
    // ungranted origins).
    if (window === window.top && typeof browser.runtime.sendMessage === "function") {
        try {
            Promise.resolve(browser.runtime.sendMessage({ type: "contentReady" })).catch(() => {});
        } catch (_) {}
    }

    /**
     * @param {string} action
     * @param {Record<string, unknown>} params
     */
    async function handleAction(action, params) {
        switch (action) {
            case "ping":
                return { ready: true };
            case "read_page":
                return readPage(params);
            case "get_page_text":
                return getPageText(params);
            case "snapshot":
                return takeSnapshot(params);
            case "find":
                return findElements(params);
            case "click":
                return clickElement(params);
            case "type_text":
                return typeText(params);
            case "prepare_native_input":
                return prepareNativeInput(params);
            case "form_input":
                return formInput(params);
            case "select_option":
                return selectOption(params);
            case "scroll":
                return scrollPage(params);
            case "press_key":
                return pressKey(params);
            case "hover":
                return hoverElement(params);
            case "drag":
                return dragElement(params);
            case "native_pointer_points":
                return nativePointerPoints(params);
            case "native_pointer_check":
                return nativePointerCheck();
            case "native_key_check":
                return nativeKeyCheck();
            case "prepare_native_key":
                return prepareNativeKey();
            case "upload_file":
                return uploadFile(params);
            case "drop_file":
                return dropFile(params);
            case "stage_files":
                return stageFiles(params);
            case "file_chunk":
                return addFileChunk(/** @type {ChunkParams} */ (params));
            case "discard_files":
                return discardFiles(params);
            case "element_rect":
                return elementRect(params);
            case "wait":
                return waitFor(params);
            case "start_trace":
                return startTrace(params);
            case "stop_trace":
                return stopTrace(params);
            case "handle_dialog":
                return handleDialog(params);
            case "read_dialog":
                return handleDialog({});
            case "get_console_messages":
                return getConsoleMessages(params);
            case "get_network_requests":
                return getNetworkRequests(params);
            default:
                throw new Error(`Unknown content action: ${action}`);
        }
    }

})();
