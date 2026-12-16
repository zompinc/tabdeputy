/**
 * MCPSafari Network Interceptor
 *
 * Captures XMLHttpRequest, fetch, and resource timings for the
 * read_network tool. Injected at document_start.
 */
(() => {
    if (window.__mcpNetworkInterceptorLoaded) return;
    window.__mcpNetworkInterceptorLoaded = true;

    /**
     * @typedef {{
     *   type: "xhr" | "fetch",
     *   method: string,
     *   url: string,
     *   truncated?: boolean,
     *   status: number,
     *   statusText: string,
     *   duration: number,
     *   responseSize?: number | null,
     *   timestamp: number,
     *   error?: string,
     * }} RequestRecord
     * @typedef {{
     *   type: "resource",
     *   url: string,
     *   initiatorType: string,
     *   transferSize: number,
     *   encodedBodySize: number,
     *   decodedBodySize: number,
     *   startTime: number,
     *   duration: number,
     *   timestamp: number,
     *   timingRestricted?: boolean,
     *   truncated?: boolean,
     * }} ResourceRecord
     * @typedef {RequestRecord | ResourceRecord} NetworkRecord
     * @typedef {{
     *   method: string,
     *   url: string,
     *   truncated: boolean,
     *   type: "xhr",
     *   startTime: number | null,
     *   recorded: boolean,
     * }} XhrMeta
     * @typedef {XhrMeta & { startTime: number }} SentXhrMeta
     * What the content script asks for; it arrives in a page message.
     * @typedef {{
     *   urlPattern?: unknown,
     *   clearIds?: unknown,
     *   type?: unknown,
     *   status?: unknown,
     *   maxResults?: unknown,
     *   clear?: unknown,
     *   includeIds?: unknown,
     * }} NetworkQuery
     */

    const MAX_REQUESTS = 500;
    const MAX_FIELD_CHARS = 2048;
    /** @type {RequestRecord[]} */
    const requests = [];
    /** @type {ResourceRecord[]} */
    const resources = [];

    // A cut that ends between the halves of a surrogate pair leaves text that
    // is not valid Unicode. This file runs in the page's world and cannot read
    // content-core.js, which carries the same text; Tests/safe-truncation.test.mjs
    // fails if the copies drift, so change them together.
    //
    // BEGIN safe-truncate
    /**
     * @param {string} text
     * @param {number} max
     */
    function clipText(text, max) {
        if (text.length <= max) return text;
        const end = (text.charCodeAt(max - 1) & 0xFC00) === 0xD800 ? max - 1 : max;
        return text.slice(0, end);
    }
    // END safe-truncate

    /**
     * @template {NetworkRecord} T
     * @param {T} record
     * @returns {T}
     */
    function boundRecord(record) {
        const fields = /** @type {Record<string, unknown>} */ (record);
        for (const key of Object.keys(fields)) {
            const value = fields[key];
            if (typeof value === "string" && value.length > MAX_FIELD_CHARS) {
                fields[key] = clipText(value, MAX_FIELD_CHARS);
                fields.truncated = true;
            }
        }
        return record;
    }

    /**
     * @param {string} type
     * @param {RequestRecord} request
     */
    function recordTraceEvent(type, request) {
        try {
            if (typeof window.__mcpRecordTraceEvent === "function") {
                window.__mcpRecordTraceEvent(`network.${type}`, {
                    type,
                    method: request.method,
                    url: request.url,
                    status: request.status,
                    statusText: request.statusText,
                    duration: request.duration,
                    error: request.error,
                }, request.timestamp);
            }
        } catch (_) { /* trace capture must not affect network behavior */ }
    }

    // Cross-origin entries without Timing-Allow-Origin report zeroed byte counts;
    // mark them so zeros read as "not permitted", not "cache hit". `duration` is
    // deliberately not part of the test: the spec leaves startTime and responseEnd
    // readable for these entries, so a restricted resource still times normally.
    /** @param {PerformanceResourceTiming} entry */
    function isTimingRestricted(entry) {
        try {
            if (new URL(entry.name).origin === location.origin) return false;
        } catch {
            return false;
        }
        return entry.transferSize === 0
            && entry.encodedBodySize === 0
            && entry.decodedBodySize === 0;
    }

    /** @param {PerformanceResourceTiming[]} entries */
    function recordResources(entries) {
        for (const entry of entries) {
            if (resources.length >= MAX_REQUESTS) resources.shift();
            /** @type {ResourceRecord} */
            const record = {
                type: "resource",
                url: entry.name,
                initiatorType: entry.initiatorType,
                transferSize: entry.transferSize,
                encodedBodySize: entry.encodedBodySize,
                decodedBodySize: entry.decodedBodySize,
                startTime: entry.startTime,
                duration: entry.duration,
                timestamp: performance.timeOrigin + entry.startTime,
            };
            if (isTimingRestricted(entry)) record.timingRestricted = true;
            resources.push(boundRecord(record));
        }
    }

    // Resource timing is an opt-in extra, so it must not be able to take the
    // XHR and fetch patching below down with it if the observer is unavailable.
    /** @type {PerformanceObserver | null} */
    let resourceObserver = null;
    try {
        resourceObserver = new PerformanceObserver((list) => recordResources(/** @type {PerformanceResourceTiming[]} */ (list.getEntries())));
        resourceObserver.observe({ type: "resource", buffered: true });
    } catch (_) {
        resourceObserver = null;
    }

    // --- XMLHttpRequest Interception ---------------------------------

    const XHROpen = /** @type {(this: XMLHttpRequest, method: string, url: string | URL, ...args: unknown[]) => void} */ (XMLHttpRequest.prototype.open);
    const XHRSend = XMLHttpRequest.prototype.send;
    // The XHRs that already carry the capture's listener. One for the object's
    // whole life, however many requests the page sends on it: a listener per
    // send recorded each request once more than the one before.
    /** @type {WeakSet<XMLHttpRequest>} */
    const capturing = new WeakSet();

    // A page that reuses its XHR often sends the next request from the handler
    // that hears the last one end, and `onload` and `onreadystatechange` run
    // before the capture's `loadend`. By then the object describes the new
    // request, so reading it there recorded the first request as the second,
    // still in flight, and never recorded the second. A request is recorded
    // instead at whichever comes first: its own `loadend` while the object is
    // still done with it, or the page's next `open`, the last moment its status
    // can be read. An `open` on a request still in flight drops it without any
    // event, and that request is recorded as aborted.
    /**
     * @param {XMLHttpRequest} xhr
     * @param {SentXhrMeta} meta
     */
    function recordXhr(xhr, meta) {
        meta.recorded = true;
        const done = xhr.readyState === 4;
        const textResponse = xhr.responseType === "" || xhr.responseType === "text" || xhr.responseType == null;
        if (requests.length >= MAX_REQUESTS) requests.shift();
        /** @type {RequestRecord} */
        const request = {
            type: "xhr",
            method: meta.method,
            url: meta.url,
            truncated: meta.truncated,
            status: done ? xhr.status : 0,
            statusText: done ? xhr.statusText : "",
            duration: Date.now() - meta.startTime,
            responseSize: !done ? 0 : textResponse ? (xhr.responseText?.length ?? 0) : null,
            timestamp: meta.startTime,
        };
        if (!done) request.error = "Aborted: the page opened the request again before it finished";
        requests.push(boundRecord(request));
        recordTraceEvent("xhr", request);
    }

    /**
     * The request this XHR sent and nothing has recorded yet, if there is one.
     * @param {XMLHttpRequest} xhr
     * @returns {SentXhrMeta | null}
     */
    function unrecorded(xhr) {
        const meta = /** @type {XhrMeta | null | undefined} */ (xhr.__mcpMeta);
        return meta && meta.startTime !== null && !meta.recorded ? /** @type {SentXhrMeta} */ (meta) : null;
    }

    // Observing a request must never be the reason it fails. Whatever the page
    // passes in, the native call is made with it unchanged and decides whether
    // that is an error; the capture is best effort and quietly gives up.
    /**
     * @this {XMLHttpRequest}
     * @param {string} method
     * @param {string | URL} url
     * @param {unknown[]} args
     */
    XMLHttpRequest.prototype.open = function (method, url, ...args) {
        try {
            const previous = unrecorded(this);
            if (previous) recordXhr(this, previous);
        } catch (_) { /* the capture must not affect the request */ }
        try {
            const target = String(url);
            this.__mcpMeta = {
                method: String(method).toUpperCase(),
                url: clipText(target, MAX_FIELD_CHARS),
                truncated: target.length > MAX_FIELD_CHARS,
                type: "xhr",
                startTime: null,
                recorded: false,
            };
        } catch (_) {
            this.__mcpMeta = null;
        }
        return XHROpen.call(this, method, url, ...args);
    };

    XMLHttpRequest.prototype.send = function (body) {
        if (this.__mcpMeta) {
            this.__mcpMeta.startTime = Date.now();
            if (!capturing.has(this)) {
                capturing.add(this);
                // `readyState` is back to 1 after an `open` inside the page's
                // own handler, and that request is not the one ending here.
                this.addEventListener("loadend", () => {
                    const pending = unrecorded(this);
                    if (pending && this.readyState === 4) recordXhr(this, pending);
                });
            }
        }
        return XHRSend.call(this, body);
    };

    // --- Fetch Interception ------------------------------------------

    const originalFetch = window.fetch;

    // The method comes from the init when it names one and otherwise from the
    // Request, which carries its own: `fetch(new Request(url, { method: "POST" }))`
    // has no init at all and is not a GET.
    /**
     * @param {RequestInfo | URL} input
     * @param {RequestInit | undefined} init
     */
    function describeFetch(input, init) {
        try {
            const options = init ?? {};
            const isRequest = typeof Request === "function" && input instanceof Request;
            const method = options.method || (isRequest ? input.method : null) || "GET";
            return {
                method: String(method).toUpperCase(),
                url: isRequest ? input.url : String(input),
            };
        } catch (_) {
            return { method: "GET", url: "" };
        }
    }

    // `init` is passed on exactly as received: the native call treats `null` and
    // `undefined` alike and reports a bad argument itself, so a default
    // parameter or a dereference here could only add failures it would not have.
    window.fetch = async function (input, init) {
        const { method, url } = describeFetch(input, init);
        const startTime = Date.now();

        try {
            const response = await originalFetch.call(this, input, init);

            if (requests.length >= MAX_REQUESTS) requests.shift();
            /** @type {RequestRecord} */
            const request = {
                type: "fetch",
                method,
                url,
                status: response.status,
                statusText: response.statusText,
                duration: Date.now() - startTime,
                timestamp: startTime,
            };
            requests.push(boundRecord(request));
            recordTraceEvent("fetch", request);

            return response;
        } catch (err) {
            if (requests.length >= MAX_REQUESTS) requests.shift();
            /** @type {RequestRecord} */
            const request = {
                type: "fetch",
                method,
                url,
                status: 0,
                statusText: "Network Error",
                duration: Date.now() - startTime,
                timestamp: startTime,
                error: String(/** @type {Error} */ (err).message || err),
            };
            requests.push(boundRecord(request));
            recordTraceEvent("fetch", request);
            throw err;
        }
    };

    // --- API for content script --------------------------------------

    // Numbers handed out on request, so the extension can name entries it was
    // shown and later clear exactly those. Assigned when an entry is first
    // asked about and never reused.
    /** @type {WeakMap<NetworkRecord, number>} */
    const recordIds = new WeakMap();
    let nextRecordId = 1;
    /** @param {NetworkRecord} record */
    function idOf(record) {
        if (!recordIds.has(record)) recordIds.set(record, nextRecordId++);
        return recordIds.get(record);
    }

    window.__mcpGetNetworkRequests = (/** @type {NetworkQuery} */ params = {}) => {
        // A URL filter is not run here. This script holds every URL as it was
        // requested, secrets included, so a filter run here would tell whoever
        // chose the pattern which entries match the real URL. The extension
        // filters the URLs it will report, and it does not send the pattern.
        // Refusing one outright means nothing can lean on it silently.
        if (params.urlPattern) {
            throw new Error("urlPattern is applied by the extension, not by the page capture.");
        }
        if (resourceObserver) recordResources(/** @type {PerformanceResourceTiming[]} */ (resourceObserver.takeRecords()));

        if (Array.isArray(params.clearIds)) {
            const gone = new Set(params.clearIds);
            for (const list of [requests, resources]) {
                for (let i = list.length - 1; i >= 0; i--) {
                    if (recordIds.has(list[i]) && gone.has(recordIds.get(list[i]))) list.splice(i, 1);
                }
            }
            return [];
        }

        /** @type {NetworkRecord[]} */
        const selected = params.type === "resource" ? resources : requests;
        let filtered = [...selected];

        if (params.type && params.type !== "all") {
            filtered = filtered.filter((r) => r.type === params.type);
        }

        if (params.status != null) {
            filtered = filtered.filter((r) => /** @type {{ status?: number }} */ (r).status === params.status);
        }

        if (/** @type {number} */ (params.maxResults) > 0) {
            filtered = filtered.slice(-(/** @type {number} */ (params.maxResults)));
        }

        if (params.clear) {
            // Clear exactly what this call returned, so a filtered read
            // never discards entries the caller never saw.
            const returned = new Set(filtered);
            for (let i = selected.length - 1; i >= 0; i--) {
                if (returned.has(selected[i])) {
                    selected.splice(i, 1);
                }
            }
        }

        return params.includeIds ? filtered.map((record) => ({ ...record, id: idOf(record) })) : filtered;
    };

    window.addEventListener("message", (event) => {
        const message = event.data;
        if (event.source !== window || message?.source !== "tabdeputyContent") return;
        if (message.type !== "get_network_requests") return;

        try {
            window.postMessage({
                source: "tabdeputyPage", id: message.id,
                data: /** @type {NonNullable<Window["__mcpGetNetworkRequests"]>} */ (window.__mcpGetNetworkRequests)(message.params || {}),
            }, "*");
        } catch (error) {
            window.postMessage({ source: "tabdeputyPage", id: message.id, error: String(/** @type {Error} */ (error).message || error) }, "*");
        }
    });
})();
