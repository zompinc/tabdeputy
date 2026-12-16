"use strict";

// Network and console capture through the Chrome DevTools Protocol, on
// Chromium only: `read_network` and `read_console` with `debugger: true`.
//
// The page-world capture (network-interceptor.js) sees only the page's own XHR
// and fetch calls, and resource timings without a status. Through the debugger
// every request the tab makes is seen, the page load included, with its status
// and headers. The browser's own console messages (failed loads, blocked
// content, deprecations), which page scripts never see, come from the Log
// domain.
//
// Recording starts at the first such call for a tab: what happened before it
// cannot be recovered. While a tab is being recorded the debugger stays
// attached for CAPTURE_HOLD_MS after the last use instead of DETACH_AFTER_MS,
// and the browser shows its debugging bar for that long. Detaching for any
// reason (idle, the user closing the bar, the tab leaving granted sites)
// discards the recording.
//
// Secret headers are redacted when they are recorded, and URLs go through
// `redactUrlSecrets`, so nothing held here is more than a read would return.

const CAPTURE_HOLD_MS = 5 * 60_000;
const MAX_CAPTURED_REQUESTS = 500;
const MAX_CAPTURED_MESSAGES = 1000;
const MAX_CAPTURED_STRING = 2048;
const MAX_CAPTURED_HEADERS = 100;

/** @type {Map<number, ReturnType<typeof newCapture>>} tabId to its recording. */
const captures = new Map();

// Header names whose values are credentials, matched in lower case, plus any
// name containing one of the words below.
const SECRET_HEADERS = new Set([
    "authorization", "proxy-authorization", "cookie", "set-cookie", "x-api-key",
]);
const SECRET_HEADER_WORDS = /token|secret|passw|api-?key|session|auth|csrf|xsrf|signature|credential|(?:^|-)key(?:$|-)/i;
// Headers whose values are URLs, which can carry secrets of their own.
// HTTP/2's `:path` is the request's path and query.
const URL_HEADERS = new Set(["location", "referer", "content-location", ":path"]);

function clipCaptured(value) {
    const text = String(value ?? "");
    if (text.length <= MAX_CAPTURED_STRING) return text;
    const end = (text.charCodeAt(MAX_CAPTURED_STRING - 1) & 0xFC00) === 0xD800
        ? MAX_CAPTURED_STRING - 1
        : MAX_CAPTURED_STRING;
    return text.slice(0, end);
}

function capturedHeaders(headers) {
    if (!headers || typeof headers !== "object") return undefined;
    const out = {};
    let count = 0;
    for (const [name, value] of Object.entries(headers)) {
        if (count >= MAX_CAPTURED_HEADERS) {
            out["(omitted)"] = `more than ${MAX_CAPTURED_HEADERS} headers`;
            break;
        }
        count += 1;
        const lower = name.toLowerCase();
        if (SECRET_HEADERS.has(lower) || SECRET_HEADER_WORDS.test(lower)) {
            out[lower] = "[redacted]";
        } else if (URL_HEADERS.has(lower)) {
            out[lower] = redactUrlSecrets(clipCaptured(value));
        } else {
            out[lower] = clipCaptured(value);
        }
    }
    return out;
}

function newCapture(mainFrameId) {
    return {
        since: Date.now(),
        mainFrameId,
        /** Oldest first. */
        requests: [],
        /** CDP requestId to its record while more events can arrive for it. */
        byRequestId: new Map(),
        /** CDP requestIds left out because their frame's site isn't granted. */
        skipped: new Set(),
        messages: [],
    };
}

function addCapturedRequest(capture, record) {
    capture.requests.push(record);
    if (capture.requests.length > MAX_CAPTURED_REQUESTS) capture.requests.shift();
}

function applyResponse(record, response) {
    if (!response) return;
    record.status = response.status;
    record.statusText = clipCaptured(response.statusText);
    record.mimeType = clipCaptured(response.mimeType);
    record.responseHeaders = capturedHeaders(response.headers);
    if (response.fromDiskCache || response.fromServiceWorker || response.fromPrefetchCache) {
        record.fromCache = true;
    }
}

const CDP_LOG_LEVELS = { verbose: "debug", info: "info", warning: "warn", error: "error" };

// Applies one CDP event to a recording. Returns false when the tab's top frame
// is navigating to a site the user has not granted, which ends the recording.
function applyCaptureEvent(capture, method, params) {
    if (!params || typeof params !== "object") return true;
    switch (method) {
        case "Network.requestWillBeSent": {
            const request = params.request ?? {};
            if (params.type === "Document" && params.frameId === capture.mainFrameId
                && !originGranted(originOfUrl(request.url))) {
                return false;
            }
            // The document that made the request, which for a frame's own
            // load is the address it is loading. A frame on a site the user
            // hasn't allowed is left alone everywhere else, so its traffic is
            // not recorded either; nor is a request with no document to judge
            // it by. A granted page's requests to other hosts are its own.
            if (!originGranted(originOfUrl(params.documentURL))) {
                capture.skipped.add(params.requestId);
                // A redirect from a granted page into one that isn't: the
                // hop it came from is finished here, and nothing that comes
                // back from the new site is written onto it.
                capture.byRequestId.delete(params.requestId);
                if (capture.skipped.size > MAX_CAPTURED_REQUESTS) {
                    capture.skipped.delete(capture.skipped.values().next().value);
                }
                return true;
            }
            const previous = capture.byRequestId.get(params.requestId);
            if (previous && params.redirectResponse) {
                applyResponse(previous, params.redirectResponse);
                previous.redirected = true;
                if (typeof params.timestamp === "number" && typeof previous.started === "number") {
                    previous.duration = Math.round((params.timestamp - previous.started) * 1000);
                }
                delete previous.started;
            }
            const record = {
                type: String(params.type ?? "Other").toLowerCase(),
                method: clipCaptured(request.method),
                url: redactUrlSecrets(clipCaptured(request.url)),
                requestHeaders: capturedHeaders(request.headers),
                timestamp: typeof params.wallTime === "number" ? Math.round(params.wallTime * 1000) : Date.now(),
                started: params.timestamp,
            };
            capture.byRequestId.set(params.requestId, record);
            addCapturedRequest(capture, record);
            return true;
        }
        case "Network.requestWillBeSentExtraInfo": {
            // The headers as sent, cookies included, which the event above lacks.
            const record = capture.byRequestId.get(params.requestId);
            if (record) record.requestHeaders = { ...record.requestHeaders, ...capturedHeaders(params.headers) };
            return true;
        }
        case "Network.responseReceived": {
            const record = capture.byRequestId.get(params.requestId);
            if (record) applyResponse(record, params.response);
            return true;
        }
        case "Network.responseReceivedExtraInfo": {
            const record = capture.byRequestId.get(params.requestId);
            if (record) record.responseHeaders = { ...record.responseHeaders, ...capturedHeaders(params.headers) };
            return true;
        }
        case "Network.loadingFinished":
        case "Network.loadingFailed": {
            const record = capture.byRequestId.get(params.requestId);
            if (!record) return true;
            capture.byRequestId.delete(params.requestId);
            if (typeof params.timestamp === "number" && typeof record.started === "number") {
                record.duration = Math.round((params.timestamp - record.started) * 1000);
            }
            delete record.started;
            if (method === "Network.loadingFinished") {
                record.transferSize = params.encodedDataLength;
            } else {
                record.error = clipCaptured(params.errorText);
                if (params.canceled) record.canceled = true;
                if (params.blockedReason) record.blockedReason = clipCaptured(params.blockedReason);
                if (record.status === undefined) record.status = 0;
            }
            return true;
        }
        case "Log.entryAdded": {
            const entry = params.entry ?? {};
            if (entry.networkRequestId && capture.skipped.has(entry.networkRequestId)) return true;
            // The browser's messages name no frame, only the resource they
            // are about, so one about a site that isn't allowed is left out.
            if (entry.url && !originGranted(originOfUrl(entry.url))) return true;
            capture.messages.push({
                level: CDP_LOG_LEVELS[entry.level] ?? "info",
                source: clipCaptured(entry.source),
                text: redactUrlsInText(clipCaptured(entry.text)),
                ...(entry.url ? { url: redactUrlSecrets(clipCaptured(entry.url)) } : {}),
                ...(typeof entry.lineNumber === "number" ? { line: entry.lineNumber } : {}),
                timestamp: typeof entry.timestamp === "number" ? Math.round(entry.timestamp) : Date.now(),
            });
            if (capture.messages.length > MAX_CAPTURED_MESSAGES) capture.messages.shift();
            return true;
        }
        default:
            return true;
    }
}

const XHR_TYPES = new Set(["xhr", "fetch"]);

function networkTypeMatches(record, type) {
    if (!type || type === "all") return true;
    // "resource" keeps the meaning it has without the debugger: everything
    // that is not the page's own XHR or fetch.
    if (type === "resource") return !XHR_TYPES.has(record.type);
    return record.type === type;
}

// The entries a read returns, oldest first, removed from `list` when `clear`
// is set: exactly those, so a filtered read never discards what it hid.
function takeCaptured(list, keep, { maxResults = 0, clear = false } = {}) {
    let matched = list.filter(keep);
    if (maxResults > 0) matched = matched.slice(-maxResults);
    if (clear) {
        const returned = new Set(matched);
        for (let i = list.length - 1; i >= 0; i--) {
            if (returned.has(list[i])) list.splice(i, 1);
        }
    }
    return matched.map((record) => {
        const copy = { ...record };
        if (copy.started !== undefined) {
            delete copy.started;
            copy.pending = true;
        }
        return copy;
    });
}

function stopCapture(tabId) {
    captures.delete(tabId);
}

// Runs `read` on the tab's recording, starting one first if there is none.
async function withCapture(tabId, read) {
    return withDebugger(tabId, async (send) => {
        let capture = captures.get(tabId);
        const started = !capture;
        if (started) {
            const tree = await send("Page.getFrameTree");
            capture = newCapture(tree?.frameTree?.frame?.id);
            captures.set(tabId, capture);
            try {
                await send("Network.enable");
                await send("Log.enable");
            } catch (err) {
                captures.delete(tabId);
                throw err;
            }
        }
        // Hold the attachment for the longer capture window.
        scheduleDetach(tabId);
        return {
            recordingSince: new Date(capture.since).toISOString(),
            ...(started ? { note: "Recording started with this call; earlier activity is not available. Read again after the page acts." } : {}),
            ...read(capture),
        };
    });
}

async function readCapturedNetwork(params) {
    const pattern = params.urlPattern ? boundedUrlPattern(params.urlPattern) : null;
    return withCapture(params.tabId, (capture) => ({
        requests: takeCaptured(
            capture.requests,
            (record) => networkTypeMatches(record, params.type)
                && (params.status == null || record.status === params.status)
                && (!pattern || pattern.test(record.url)),
            params,
        ),
    }));
}

async function readCapturedConsole(params) {
    const pattern = params.pattern ? boundedUrlPattern(params.pattern, "pattern") : null;
    return withCapture(params.tabId, (capture) => ({
        messages: takeCaptured(
            capture.messages,
            (message) => (!params.level || params.level === "all" || message.level === params.level)
                && (!pattern || pattern.test(message.text)),
            params,
        ),
    }));
}

if (browser.debugger) {
    browser.debugger.onEvent.addListener((source, method, params) => {
        const capture = captures.get(source.tabId);
        if (!capture) return;
        if (!applyCaptureEvent(capture, method, params)) {
            stopCapture(source.tabId);
            detachDebugger(source.tabId);
        }
    });
}
