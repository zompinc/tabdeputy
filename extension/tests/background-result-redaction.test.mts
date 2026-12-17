import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

// The background files that redact a tool's result before it leaves the
// browser, loaded as the extension joins them, with a browser that has
// nothing in it: only the redaction is used.
type ConsoleMessage = { level: string; text: string; timestamp: number; id?: number };
type ContentRequest = { action: string; params: { pattern?: string; clearIds?: number[] } };

function loadRedaction() {
    const context = vm.createContext({
        browser: { runtime: { getManifest: () => ({ manifest_version: 3, permissions: [] }) }, tabs: {} },
        URL,
        console,
    });
    for (const file of ["background-config.js", "background-state.js", "url-redaction.js", "background-tabs.js", "background-capture.js", "background-router.js"]) {
        vm.runInContext(extensionSource(file), context, { filename: file });
    }
    return (action: string, data: unknown, params: Record<string, unknown> = {}) => vm.runInContext("redactResult", context)(action, data, params);
}

test("read_page's text is not taken for HTML", () => {
    const redact = loadRedaction();
    const text = 'Example: href="/cb?token=shown-on-the-page"';
    assert.equal(redact("read_page", text, { format: "text" }), text);
});

test("a screenshot's tab URL loses its secrets", () => {
    const redact = loadRedaction();
    const out = redact("screenshot", { image: "x", url: "https://app.example/cb?code=c0de&state=st4te#access_token=t0k" });
    assert.doesNotMatch(out.url, /c0de|t0k/);
    assert.match(out.url, /^https:\/\/app\.example\/cb\?/);
});

test("the page's console messages lose the secrets in their URLs", () => {
    const redact = loadRedaction();
    const out = redact("read_console", {
        messages: [{ level: "error", text: "fetch failed: https://api.example/v1?access_token=t0k (500)", timestamp: 1 }],
    });
    assert.doesNotMatch(JSON.stringify(out), /t0k/);
    assert.match(out.messages[0].text, /^fetch failed: https:\/\/api\.example\/v1\?access_token=/);
});

// read_console with a pattern: the page is asked for every message and the
// pattern runs here, on the redacted text, as read_network's urlPattern does.
// Run in the page, it would say whether the real text matched.
async function readConsole(params: Record<string, unknown>, messages: ConsoleMessage[]) {
    const context = vm.createContext({
        browser: { runtime: { getManifest: () => ({ manifest_version: 3, permissions: [] }) }, tabs: {} },
        URL,
        console,
    });
    for (const file of ["background-config.js", "background-state.js", "url-redaction.js", "background-tabs.js", "background-capture.js", "background-router.js"]) {
        vm.runInContext(extensionSource(file), context, { filename: file });
    }
    const sent: ContentRequest[] = [];
    context.sendToContentScript = async (tabId: number, request: ContentRequest) => {
        sent.push(JSON.parse(JSON.stringify(request)));
        return request.params.clearIds ? [] : messages.map((m) => ({ ...m }));
    };
    const result = await vm.runInContext("routeAction", context)("read_console", { tabId: 1, ...params });
    return { result: vm.runInContext("redactResult", context)("read_console", result, params), sent };
}

test("read_console's pattern runs on the redacted text, never in the page", async () => {
    const messages = [
        { level: "log", text: "GET https://api.example/v1?access_token=abc123", timestamp: 1, id: 1 },
        { level: "log", text: "plain message", timestamp: 2, id: 2 },
    ];
    const { result, sent } = await readConsole({ pattern: "access_token=a", clear: true }, messages);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), []);
    assert.equal(sent.length, 1, "nothing matched, so nothing is cleared");
    assert.equal(sent[0].params.pattern, undefined);

    const plain = await readConsole({ pattern: "plain", clear: true }, messages);
    assert.deepEqual(plain.result.map((m: ConsoleMessage) => m.text), ["plain message"]);
    assert.equal("id" in plain.result[0], false);
    assert.deepEqual(plain.sent[1].params.clearIds, [2]);
});

test("a trace's console messages and attribute values lose their URL secrets", () => {
    const redact = loadRedaction();
    const trace = {
        events: [
            { type: "console.log", message: "loaded https://api.example/?token=SECRET1" },
            { type: "dom.mutation", attribute: "data-config", value: '{"u":"https://x.example/?token=SECRET2"}' },
            { type: "dom.mutation", attribute: "style", oldValue: "background:url(https://x.example/a?sig=SECRET3)" },
        ],
    };
    redact("stop_trace", trace);
    assert.doesNotMatch(JSON.stringify(trace), /SECRET/);
});

test("read_console refuses a pattern that could run away", async () => {
    await assert.rejects(readConsole({ pattern: "(a+)+$" }, []), /Unsupported filter/);
});

test("URLs in text lose their secrets whatever their scheme or escaping", () => {
    const context = vm.createContext({ URL });
    vm.runInContext(extensionSource("url-redaction.js"), context);
    const redact = vm.runInContext("redactUrlsInText", context);
    for (const text of [
        "WebSocket connection to 'wss://h.example/s?token=SECRET1' failed",
        "background:url(//cdn.example/x?Signature=SECRET2)",
        "fetch /api?access_token=SECRET3 failed",
        '{"next":"https:\\/\\/h.example\\/cb?token=SECRET4"}',
        '{"u":"https://h.example/?a=1\\u0026token=SECRET5"}',
        "x_https://h.example/?token=SECRET6",
    ]) {
        assert.doesNotMatch(redact(text), /SECRET/, text);
    }
    assert.equal(redact("see https://h.example/docs?page=2 for more"), "see https://h.example/docs?page=2 for more");
});
