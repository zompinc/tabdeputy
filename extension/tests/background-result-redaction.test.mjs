import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mjs";

// The background files that redact a tool's result before it leaves the
// browser, loaded as the extension joins them, with a browser that has
// nothing in it: only the redaction is used.
function loadRedaction() {
    const context = vm.createContext({
        browser: { runtime: { getManifest: () => ({ manifest_version: 3, permissions: [] }) }, tabs: {} },
        URL,
        console,
    });
    for (const file of ["background-config.js", "background-state.js", "background-tabs.js", "background-capture.js", "background-router.js"]) {
        vm.runInContext(extensionSource(file), context, { filename: file });
    }
    return (action, data, params = {}) => vm.runInContext("redactResult", context)(action, data, params);
}

test("read_page's HTML loses the secrets in its links and forms", () => {
    const redact = loadRedaction();
    const html = '<a href="/cb?code=abc&amp;state=xyz">back</a>'
        + '<form action="https://app.example/save?access_token=t0k"></form>'
        + '<img src="https://cdn.example/i.png?sig=s1g" srcset="/a.png?token=t1 1x, /b.png?token=t2 2x">'
        + '<div data-next="https://app.example/next?session_id=s3ss">x</div>'
        + '<a href="/search?q=shoes&amp;page=2">next</a>';
    const out = redact("read_page", html, { format: "html" });
    assert.doesNotMatch(out, /abc|t0k|s1g|t1 |t2 |s3ss/);
    assert.match(out, /href="\/search\?q=shoes&amp;page=2"/, "a link without secrets is unchanged");
    assert.match(out, />back<\/a>/);
});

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
