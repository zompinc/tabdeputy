import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { extensionSource } from "./helpers/extension-sources.mts";

const source = extensionSource("console-interceptor.js");

type ConsoleEntry = { id: number; level: string; text: string; truncated?: boolean };
type ConsoleQuery = { includeIds?: boolean; clearIds?: number[]; level?: string; clear?: boolean; pattern?: string };
type PageListener = (event: { reason: unknown }) => void;
type FakeConsole = Record<"log" | "warn" | "error" | "info" | "debug", (...args: unknown[]) => void>;
type FakeWindow = {
    addEventListener(type: string, fn: PageListener): void;
    postMessage(): void;
    window?: FakeWindow;
    __mcpGetConsoleMessages(query: ConsoleQuery): ConsoleEntry[];
};
type InterceptorContext = {
    console: FakeConsole;
    window: FakeWindow;
    Date: DateConstructor; JSON: JSON; RegExp: RegExpConstructor; String: StringConstructor; Set: SetConstructor;
};

function loadInterceptor() {
    const context: InterceptorContext = {
        console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
        window: { addEventListener() {}, postMessage() {} } as Partial<FakeWindow> as FakeWindow,
        Date, JSON, RegExp, String, Set,
    };
    context.window.window = context.window;
    vm.runInNewContext(source, context);
    return context;
}

test("clearing what the extension reported keeps messages the caller never saw", () => {
    const { console: patched, window } = loadInterceptor();

    patched.log("alpha keep-me");
    patched.log("beta match-me");

    const all = window.__mcpGetConsoleMessages({ includeIds: true });
    const matched = all.filter((m) => m.text.includes("match-me"));
    window.__mcpGetConsoleMessages({ clearIds: matched.map((m) => m.id) });
    const remaining = window.__mcpGetConsoleMessages({});

    assert.deepEqual(Array.from(remaining, (m) => m.text), ["alpha keep-me"]);
});

test("clearing a level-filtered read leaves the other levels intact", () => {
    const { console: patched, window } = loadInterceptor();

    patched.log("a log line");
    patched.error("an error line");

    window.__mcpGetConsoleMessages({ level: "error", clear: true });
    const remaining = window.__mcpGetConsoleMessages({});

    assert.deepEqual(Array.from(remaining, (m) => m.text), ["a log line"]);
});

test("clearing an unfiltered read empties the buffer", () => {
    const { console: patched, window } = loadInterceptor();

    patched.log("one");
    patched.warn("two");

    window.__mcpGetConsoleMessages({ clear: true });

    assert.deepEqual(Array.from(window.__mcpGetConsoleMessages({})), []);
});

test("a pattern is never run in the page, on the unredacted text", () => {
    const { console: patched, window } = loadInterceptor();

    patched.log("GET https://api.example/?access_token=abc");

    assert.throws(() => window.__mcpGetConsoleMessages({ pattern: "token=a" }), /applied by the extension/);
});


// Errors are built inside the sandbox, as a page's own are.
const inPage = (context: InterceptorContext, code: string) => vm.runInContext(code, context);

test("an Error is captured with its name, message and stack, not as {}", () => {
    const context = loadInterceptor();
    const error = inPage(context, `(() => {
        const e = new TypeError("cannot read x");
        e.stack = "TypeError: cannot read x\\n    at render (app.js:10:5)";
        return e;
    })()`);

    context.console.error("failed:", error);
    const [entry] = context.window.__mcpGetConsoleMessages({});

    assert.match(entry.text, /^failed: TypeError: cannot read x\n    at render \(app\.js:10:5\)$/);
    assert.doesNotMatch(entry.text, /\{\}/);
});

test("a stack with no header, as Safari writes it, gets one", () => {
    const context = loadInterceptor();
    const error = inPage(context, `(() => {
        const e = new RangeError("too deep");
        e.stack = "render@app.js:10:5\\nmain@app.js:2:1";
        return e;
    })()`);

    context.console.error(error);
    const [entry] = context.window.__mcpGetConsoleMessages({});

    assert.equal(entry.text, "RangeError: too deep\nrender@app.js:10:5\nmain@app.js:2:1");
});

test("an Error's stack is bounded and the entry says so", () => {
    const context = loadInterceptor();
    const error = inPage(context, `(() => {
        const e = new Error("deep");
        e.stack = "Error: deep\\n" + "    at frame (app.js:1:1)\\n".repeat(5000);
        return e;
    })()`);

    context.console.error(error);
    const [entry] = context.window.__mcpGetConsoleMessages({});

    assert.ok(entry.text.length < 2048 + 64, `${entry.text.length} characters`);
    assert.equal(entry.truncated, true);
});

test("an Error without a stack or a message still reads as an error", () => {
    const context = loadInterceptor();
    const bare = inPage(context, `(() => { const e = new Error(""); e.stack = undefined; return e; })()`);

    context.console.warn(bare);
    const [entry] = context.window.__mcpGetConsoleMessages({});

    assert.equal(entry.text, "Error");
});

test("an unhandled rejection with an Error reports the Error", () => {
    const listeners: Record<string, PageListener> = {};
    const context: InterceptorContext = {
        console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
        window: { addEventListener: (type: string, fn: PageListener) => { listeners[type] = fn; }, postMessage() {} } as Partial<FakeWindow> as FakeWindow,
        Date, JSON, RegExp, String, Set,
    };
    context.window.window = context.window;
    vm.runInNewContext(source, context);
    const reason = vm.runInContext(`(() => { const e = new Error("nope"); e.stack = ""; return e; })()`, context);

    listeners.unhandledrejection({ reason });
    const [entry] = context.window.__mcpGetConsoleMessages({});

    assert.equal(entry.text, "Unhandled Promise Rejection: Error: nope");
});

test("values JSON cannot carry are named instead of vanishing", () => {
    const context = loadInterceptor();
    const { console: patched, window } = context;

    patched.log(undefined);
    patched.log(function handler() {});
    patched.log(Symbol("tag"));
    patched.log(10n);
    patched.log({ nested: inPage(context, `(() => { const e = new Error("inner"); e.stack = ""; return e; })()`), run() {} });
    const texts = Array.from(window.__mcpGetConsoleMessages({}), (m) => m.text);

    assert.equal(texts[0], "undefined");
    assert.equal(texts[1], "[Function handler]");
    assert.equal(texts[2], "Symbol(tag)");
    assert.equal(texts[3], "10n");
    assert.equal(texts[4], '{"nested":"Error: inner","run":"[Function run]"}');
});

test("capture bounds large arguments", () => {
    const { console: patched, window } = loadInterceptor();
    patched.log("a".repeat(100_000));
    const entries = window.__mcpGetConsoleMessages({});
    assert.equal(entries[0].text.length, 8192);
    assert.equal(entries[0].truncated, true);
});
