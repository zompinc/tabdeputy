import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

// background-capture.js with the few globals it takes from the other
// background files stubbed. `browser` has no `debugger`, so no listener is
// added and each test drives `applyCaptureEvent` itself.
function loadCapture({ granted = ["https://app.example"] }: { granted?: string[] } = {}) {
    const context = vm.createContext({
        browser: {},
        URL,
        originOfUrl: (url: string) => {
            try {
                return new URL(url).origin;
            } catch {
                return null;
            }
        },
        originGranted: (origin: string) => granted.includes(origin),
        redactUrlSecrets: (url: string) => String(url).replace(/token=[^&]*/g, "token=[redacted]"),
    });
    context.redactUrlsInText = (text: string) => String(text).replace(/token=[^&\s]*/g, "token=[redacted]");
    vm.runInContext(`${extensionSource("background-capture.js")}
        globalThis.api = { newCapture, applyCaptureEvent, takeCaptured, networkTypeMatches };`, context);
    return context.api;
}

function plain(value: unknown) {
    return JSON.parse(JSON.stringify(value));
}

function sent(api: ReturnType<typeof loadCapture>, capture: unknown, requestId: string, url: string, extra: Record<string, unknown> = {}) {
    return api.applyCaptureEvent(capture, "Network.requestWillBeSent", {
        requestId,
        frameId: "main",
        documentURL: "https://app.example/",
        type: "XHR",
        request: { url, method: "GET", headers: { Accept: "*/*" } },
        timestamp: 10,
        wallTime: 1_700_000_000,
        ...extra,
    });
}

test("a finished request carries its status, headers, size and duration", () => {
    const api = loadCapture();
    const capture = api.newCapture("main");
    sent(api, capture, "1", "https://app.example/api?token=abc");
    api.applyCaptureEvent(capture, "Network.responseReceived", {
        requestId: "1",
        response: { status: 201, statusText: "Created", mimeType: "application/json", headers: { "Content-Type": "application/json" } },
    });
    api.applyCaptureEvent(capture, "Network.loadingFinished", { requestId: "1", timestamp: 10.25, encodedDataLength: 321 });

    assert.deepEqual(plain(capture.requests), [{
        type: "xhr",
        method: "GET",
        url: "https://app.example/api?token=[redacted]",
        requestHeaders: { accept: "*/*" },
        timestamp: 1_700_000_000_000,
        status: 201,
        statusText: "Created",
        mimeType: "application/json",
        responseHeaders: { "content-type": "application/json" },
        duration: 250,
        transferSize: 321,
    }]);
});

test("secret headers are redacted, URL headers lose their secrets", () => {
    const api = loadCapture();
    const capture = api.newCapture("main");
    sent(api, capture, "1", "https://app.example/");
    api.applyCaptureEvent(capture, "Network.requestWillBeSentExtraInfo", {
        requestId: "1",
        headers: { Cookie: "sid=1", Authorization: "Bearer x", "X-CSRF-Token": "t", "X-Session-Id": "s", Referer: "https://app.example/?token=abc" },
    });
    api.applyCaptureEvent(capture, "Network.responseReceivedExtraInfo", {
        requestId: "1",
        headers: { "Set-Cookie": "sid=2", Location: "https://app.example/next?token=def", "Cache-Control": "no-store" },
    });

    const [record] = plain(capture.requests);
    assert.deepEqual(record.requestHeaders, {
        accept: "*/*",
        cookie: "[redacted]",
        authorization: "[redacted]",
        "x-csrf-token": "[redacted]",
        "x-session-id": "[redacted]",
        referer: "https://app.example/?token=[redacted]",
    });
    assert.deepEqual(record.responseHeaders, {
        "set-cookie": "[redacted]",
        location: "https://app.example/next?token=[redacted]",
        "cache-control": "no-store",
    });
});

test("a redirect finishes the first hop and records the next one", () => {
    const api = loadCapture();
    const capture = api.newCapture("main");
    sent(api, capture, "1", "https://app.example/old");
    sent(api, capture, "1", "https://app.example/new", {
        timestamp: 10.1,
        redirectResponse: { status: 301, statusText: "Moved", headers: { Location: "/new" } },
    });
    api.applyCaptureEvent(capture, "Network.responseReceived", { requestId: "1", response: { status: 200, headers: {} } });

    const [first, second] = plain(api.takeCaptured(capture.requests, () => true));
    assert.equal(first.status, 301);
    assert.equal(first.redirected, true);
    assert.equal(first.duration, 100);
    assert.equal(first.pending, undefined);
    assert.equal(second.url, "https://app.example/new");
    assert.equal(second.status, 200);
    assert.equal(second.pending, true, "still loading: no loadingFinished yet");
});

test("a failed request reads as status 0 with its error", () => {
    const api = loadCapture();
    const capture = api.newCapture("main");
    sent(api, capture, "1", "https://blocked.example/ad.js", { type: "Script" });
    api.applyCaptureEvent(capture, "Network.loadingFailed", {
        requestId: "1", timestamp: 10.5, errorText: "net::ERR_BLOCKED_BY_CLIENT", blockedReason: "inspector",
    });

    const [record] = plain(capture.requests);
    assert.equal(record.type, "script");
    assert.equal(record.status, 0);
    assert.equal(record.error, "net::ERR_BLOCKED_BY_CLIENT");
    assert.equal(record.blockedReason, "inspector");
});

test("the top frame leaving granted sites ends the recording without recording it", () => {
    const api = loadCapture();
    const capture = api.newCapture("main");
    assert.equal(sent(api, capture, "1", "https://other.example/", { type: "Document" }), false);
    assert.equal(capture.requests.length, 0);
    // An iframe's document is the granted page's own business.
    assert.equal(sent(api, capture, "2", "https://other.example/frame", { type: "Document", frameId: "child" }), true);
    assert.equal(sent(api, capture, "3", "https://app.example/next", { type: "Document" }), true);
});

// A frame from a site the user hasn't allowed is left alone everywhere else,
// so its traffic isn't recorded either: its requests carry its own cookies and
// tokens, and its addresses say what the user does there.
test("requests made by a frame on a site that isn't allowed are not recorded", () => {
    const api = loadCapture();
    const capture = api.newCapture("main");
    sent(api, capture, "1", "https://bank.example/api?acct=1", { frameId: "child", documentURL: "https://bank.example/widget" });
    sent(api, capture, "2", "https://bank.example/widget", { type: "Document", frameId: "child", documentURL: "https://bank.example/widget" });
    api.applyCaptureEvent(capture, "Network.requestWillBeSentExtraInfo", { requestId: "1", headers: { Cookie: "s=1" } });
    api.applyCaptureEvent(capture, "Network.loadingFinished", { requestId: "1", timestamp: 11, encodedDataLength: 5 });
    // The granted page's own request to the same host is its business.
    sent(api, capture, "3", "https://bank.example/pixel", { documentURL: "https://app.example/" });
    assert.deepEqual(plain(capture.requests.map((r: { url: string }) => r.url)), ["https://bank.example/pixel"]);
});

test("a request with no document to judge it by is not recorded", () => {
    const api = loadCapture();
    const capture = api.newCapture("main");
    sent(api, capture, "1", "https://app.example/sw-fetch", { documentURL: undefined, frameId: undefined });
    assert.equal(capture.requests.length, 0);
});

test("the browser's messages about a request that wasn't recorded are dropped too", () => {
    const api = loadCapture();
    const capture = api.newCapture("main");
    sent(api, capture, "9", "https://bank.example/api", { frameId: "child", documentURL: "https://bank.example/widget" });
    api.applyCaptureEvent(capture, "Log.entryAdded", {
        entry: { source: "network", level: "error", text: "Failed: https://bank.example/api", networkRequestId: "9", timestamp: 1 },
    });
    assert.equal(capture.messages.length, 0);
});

test("the browser's console messages are kept with their URLs redacted", () => {
    const api = loadCapture();
    const capture = api.newCapture("main");
    api.applyCaptureEvent(capture, "Log.entryAdded", {
        entry: {
            source: "network",
            level: "error",
            text: "Failed to load resource: https://app.example/x?token=abc returned 404",
            url: "https://app.example/x?token=abc",
            timestamp: 1_700_000_000_123.4,
        },
    });
    assert.deepEqual(plain(capture.messages), [{
        level: "error",
        source: "network",
        text: "Failed to load resource: https://app.example/x?token=[redacted] returned 404",
        url: "https://app.example/x?token=[redacted]",
        timestamp: 1_700_000_000_123,
    }]);
});

test("the buffer keeps the newest 500 requests", () => {
    const api = loadCapture();
    const capture = api.newCapture("main");
    for (let i = 0; i < 510; i += 1) sent(api, capture, String(i), `https://app.example/${i}`);
    assert.equal(capture.requests.length, 500);
    assert.equal(capture.requests[0].url, "https://app.example/10");
});

test("type filters keep resource meaning everything but XHR and fetch", () => {
    const api = loadCapture();
    const by = (type: string) => ["document", "xhr", "fetch", "image"].filter((t) => api.networkTypeMatches({ type: t }, type));
    assert.deepEqual(by("all"), ["document", "xhr", "fetch", "image"]);
    assert.deepEqual(by("resource"), ["document", "image"]);
    assert.deepEqual(by("fetch"), ["fetch"]);
});

test("clear removes exactly what a filtered read returned", () => {
    const api = loadCapture();
    const list = [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }];
    const read = api.takeCaptured(list, (r: { n: number }) => r.n % 2 === 0, { maxResults: 1, clear: true });
    assert.deepEqual(plain(read), [{ n: 4 }]);
    assert.deepEqual(plain(list), [{ n: 1 }, { n: 2 }, { n: 3 }]);
});

test("HTTP/2's :path header and API key headers lose their secrets", () => {
    const api = loadCapture();
    const capture = api.newCapture("main");
    sent(api, capture, "1", "https://app.example/api");
    api.applyCaptureEvent(capture, "Network.requestWillBeSentExtraInfo", {
        requestId: "1",
        headers: {
            ":path": "/api?token=abc",
            "Ocp-Apim-Subscription-Key": "k1",
            "X-Functions-Key": "k2",
            "X-Access-Key": "k3",
            "Keep-Alive": "timeout=5",
        },
    });
    const [record] = plain(capture.requests);
    assert.equal(record.requestHeaders[":path"], "/api?token=[redacted]");
    assert.equal(record.requestHeaders["ocp-apim-subscription-key"], "[redacted]");
    assert.equal(record.requestHeaders["x-functions-key"], "[redacted]");
    assert.equal(record.requestHeaders["x-access-key"], "[redacted]");
    assert.equal(record.requestHeaders["keep-alive"], "timeout=5");
});

// A granted frame's request that redirects to a site that isn't allowed: the
// hop into it, and what comes back from there, stay out of the record.
test("a redirect into a site that isn't allowed doesn't add that site's response", () => {
    const api = loadCapture();
    const capture = api.newCapture("main");
    sent(api, capture, "1", "https://app.example/go");
    sent(api, capture, "1", "https://bank.example/home", {
        type: "Document",
        frameId: "child",
        documentURL: "https://bank.example/home",
        redirectResponse: { status: 302, headers: {} },
    });
    api.applyCaptureEvent(capture, "Network.responseReceived", {
        requestId: "1",
        response: { status: 200, statusText: "OK", mimeType: "text/html", headers: { "X-Account": "42" } },
    });
    api.applyCaptureEvent(capture, "Network.loadingFinished", { requestId: "1", timestamp: 11, encodedDataLength: 999 });
    assert.equal(capture.requests.length, 1);
    assert.equal(capture.requests[0].status, undefined);
    assert.equal(capture.requests[0].transferSize, undefined);
});

// The browser's messages name no frame, so one about a resource on a site
// that isn't allowed is left out.
test("the browser's messages about a site that isn't allowed are dropped", () => {
    const api = loadCapture();
    const capture = api.newCapture("main");
    api.applyCaptureEvent(capture, "Log.entryAdded", {
        entry: { source: "violation", level: "warning", text: "Mixed content at https://bank.example/acct/42", url: "https://bank.example/acct/42", timestamp: 1 },
    });
    assert.equal(capture.messages.length, 0);
});
