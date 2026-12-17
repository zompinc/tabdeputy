import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { contentScriptSource, extensionSource } from "./helpers/extension-sources.mts";

// Cutting page text with a plain slice ends between the halves of a surrogate
// pair whenever an emoji straddles the limit, and the lone half is not valid
// Unicode. The cut is written once for the content scripts and once more for
// each MAIN-world script, which cannot read the content scripts' scope. These
// tests are the reason that is tolerable: the copies must be the same text, and
// every site that cuts page text must come out well formed.

const BEGIN = "// BEGIN safe-truncate";
const END = "// END safe-truncate";
const COPIES = [
    "content-core.js",
    "console-interceptor.js",
    "dialog-interceptor.js",
    "network-interceptor.js",
    "trace-interceptor.js",
];

function clipBlock(file: string): string {
    const text = extensionSource(file);
    const start = text.indexOf(BEGIN);
    const end = text.indexOf(END);
    assert.ok(start !== -1 && end > start, `${file} should mark the truncation helper`);
    return text.slice(start + BEGIN.length, end).trim();
}

function loadClip(file: string): (text: string, limit: number) => string {
    const context = vm.createContext({});
    vm.runInContext(`${clipBlock(file)}\nthis.clipText = clipText;`, context);
    return context.clipText;
}

const EMOJI = "\u{1F600}";

// A string whose emoji occupies units `limit - 1` and `limit`, so any cut at
// `limit` falls between its halves.
const straddling = (limit: number) => `${"x".repeat(limit - 1)}${EMOJI}tail`;

test("every copy of the truncation helper is the same text", () => {
    const [first, ...rest] = COPIES.map(clipBlock);
    for (const other of rest) assert.equal(other, first);
});

for (const file of COPIES) {
    test(`${file} never ends a cut inside a surrogate pair`, () => {
        const clipText = loadClip(file);

        const cut = clipText(straddling(10), 10);

        assert.equal(cut, "x".repeat(9));
        assert.ok(cut.isWellFormed());
        assert.equal(clipText(`${"x".repeat(8)}${EMOJI}tail`, 10), `${"x".repeat(8)}${EMOJI}`);
        assert.equal(clipText("short", 10), "short");
        assert.equal(clipText("abcdef", 3), "abc");
        assert.equal(clipText(EMOJI, 0), "");
    });
}

// ─── Content script sites ────────────────────────────────────────────

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

type FakeText = { nodeType: typeof TEXT_NODE; textContent: string };
type FakeNode = FakeElement | FakeText;
type FakeElement = {
    nodeType: typeof ELEMENT_NODE;
    tagName: string;
    attributes: Record<string, string>;
    hidden: boolean;
    id: string;
    className: string;
    childNodes: FakeNode[];
    children: FakeElement[];
    textContent: string;
    innerText?: string;
    parentElement?: FakeElement;
    getAttribute(name: string): string | null;
    getBoundingClientRect(): { x: number; y: number; left: number; top: number; width: number; height: number };
    getClientRects(): object[];
    scrollIntoView(): void;
    focus(): void;
    dispatchEvent(): boolean;
    getRootNode(): { elementFromPoint(): FakeElement; querySelector(): null };
    closest(): null;
    contains(other: unknown): boolean;
};
type ElementOptions = { attributes?: Record<string, string>; id?: string; className?: string };

type ContentResponse = { data?: any; error?: string | null };
type RuntimeListener = (
    message: { action: string; params: object },
    sender: object,
    sendResponse: (response: ContentResponse) => void
) => void;
type PageListener = (event: { source: unknown; data: object }) => void;

function el(tag: string, options: ElementOptions = {}, children: FakeNode[] = []): FakeElement {
    const node = {
        nodeType: ELEMENT_NODE,
        tagName: tag.toUpperCase(),
        attributes: options.attributes || {},
        hidden: false,
        id: options.id || "",
        className: options.className || "",
        childNodes: children,
        getAttribute(name: string) {
            return name in this.attributes ? this.attributes[name] : null;
        },
        getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, width: 10, height: 10 }),
        getClientRects: () => [{}],
        scrollIntoView() {},
        focus() {},
        dispatchEvent() { return true; },
        getRootNode: () => ({ elementFromPoint: () => node, querySelector: () => null }),
        closest: () => null,
        contains: (other: unknown) => other === node,
    } as FakeElement;
    for (const child of children) if (child.nodeType === ELEMENT_NODE) child.parentElement = node;
    Object.defineProperty(node, "children", {
        get: () => node.childNodes.filter((c) => c.nodeType === ELEMENT_NODE),
    });
    Object.defineProperty(node, "textContent", {
        get: () => node.childNodes.map((c) => c.textContent).join(""),
    });
    return node;
}

const text = (value: string): FakeText => ({ nodeType: TEXT_NODE, textContent: value });

function loadContent(body: FakeElement) {
    let listener: RuntimeListener;
    const document = {
        body,
        documentElement: body,
        activeElement: null,
        getElementById: () => null,
        querySelector: (selector: string): FakeElement | null => document.querySelectorAll(selector)[0] || null,
        querySelectorAll: (selector: string): FakeElement[] => {
            const all: FakeElement[] = [];
            const collect = (node: FakeElement) => { for (const child of node.children) { all.push(child); collect(child); } };
            collect(body);
            return selector === "*" ? all : all.filter((node) => `#${node.id}` === selector);
        },
        createTreeWalker(root: FakeElement, _show: number, filter: { acceptNode(node: FakeElement): number }) {
            const queue: FakeElement[] = [];
            const collect = (node: FakeElement) => { for (const child of node.children) { queue.push(child); collect(child); } };
            collect(root);
            return {
                nextNode() {
                    while (queue.length) {
                        const node = queue.shift()!;
                        if (filter.acceptNode(node) === 1) return node;
                    }
                    return null;
                },
            };
        },
    };
    vm.runInNewContext(contentScriptSource(), {
        browser: { runtime: { onMessage: { addListener: (fn: RuntimeListener) => { listener = fn; } } } },
        document,
        Node: { ELEMENT_NODE, TEXT_NODE },
        NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
        WeakRef,
        setTimeout,
        clearTimeout,
        MouseEvent: class { declare type: string; constructor(type: string) { this.type = type; } },
        window: {
            addEventListener() {},
            removeEventListener() {},
            postMessage() {},
            innerWidth: 1200,
            innerHeight: 800,
            getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
        },
    });
    return (action: string, params: object) => new Promise<ContentResponse>((resolve) => listener({ action, params }, {}, resolve));
}

test("read_page text is cut on a code point", async () => {
    const body = el("body");
    body.innerText = straddling(100) + "x".repeat(50);
    const call = loadContent(body);

    const { data } = await call("read_page", { format: "text", maxChars: 100 });

    const kept = data.slice(0, data.indexOf("\n\n[truncated"));
    assert.equal(kept, "x".repeat(99));
    assert.ok(data.isWellFormed());
    assert.match(data, /99 returned/);
});

test("snapshot text and names are cut on a code point", async () => {
    // 497 units are kept before the ellipsis, so the emoji sits at 496 and 497.
    const long = straddling(497) + "y".repeat(100);
    const body = el("body", {}, [el("p", {}, [text(long)])]);
    const call = loadContent(body);

    const { data } = await call("snapshot", {});

    const paragraph = data.children[0];
    assert.equal(paragraph.text, `${"x".repeat(496)}...`);
    assert.ok(JSON.stringify(data).length > 0 && paragraph.text.isWellFormed());
});

test("find cuts text and class names on a code point", async () => {
    const target = el("div", { id: "t", className: straddling(100) + "z" }, [text(straddling(100) + "z")]);
    const call = loadContent(el("body", {}, [target]));

    const { data, error } = await call("find", { selector: "#t" });
    assert.equal(error, null);

    assert.equal(data[0].text, "x".repeat(99));
    assert.equal(data[0].className, "x".repeat(99));
    assert.ok(JSON.stringify(data).isWellFormed());
});

test("click reports the label it hit cut on a code point", async () => {
    const target = el("button", { id: "b" }, [text(straddling(50) + "z")]);
    const call = loadContent(el("body", {}, [target]));

    const { data } = await call("click", { selector: "#b", force: true });

    assert.equal(data, `Clicked <button>: "${"x".repeat(49)}"`);
});

// ─── Page-world replies ──────────────────────────────────────────────

function replyHarness() {
    let runtimeListener: RuntimeListener;
    const listeners = new Set<PageListener>();
    const posted: { id: string }[] = [];
    const window = {
        addEventListener: (type: string, fn: PageListener) => { if (type === "message") listeners.add(fn); },
        removeEventListener: (type: string, fn: PageListener) => { if (type === "message") listeners.delete(fn); },
        postMessage: (message: { id: string }) => posted.push(message),
    };
    vm.runInNewContext(contentScriptSource(), {
        browser: { runtime: { onMessage: { addListener: (fn: RuntimeListener) => { runtimeListener = fn; } } } },
        document: {},
        crypto: globalThis.crypto,
        setTimeout: () => 0,
        clearTimeout() {},
        window,
    });
    return async (action: string, payload: object) => {
        const pending = new Promise<ContentResponse>((resolve) => runtimeListener({ action, params: {} }, {}, resolve));
        await new Promise((resolve) => setImmediate(resolve));
        for (const listener of [...listeners]) {
            listener({ source: window, data: { source: "tabdeputyPage", id: posted.at(-1)!.id, ...payload } });
        }
        return pending;
    };
}

test("a page-world reply string is cut on a code point", async () => {
    const ask = replyHarness();

    const response = await ask("get_console_messages", { data: [{ text: straddling(8192) }] });

    assert.equal(response.data[0].text, "x".repeat(8191));
    assert.ok(JSON.stringify(response.data).isWellFormed());
});

test("a page-world error message is cut on a code point", async () => {
    const ask = replyHarness();

    const response = await ask("get_console_messages", { error: straddling(1024) });

    assert.equal(response.error, "x".repeat(1023));
});

// ─── MAIN-world scripts ──────────────────────────────────────────────

type FakeConsole = Record<"log" | "warn" | "error" | "info" | "debug", (...args: unknown[]) => void>;
type ConsoleMessage = { text: string; truncated?: boolean };
type ConsoleWindow = {
    addEventListener(): void;
    postMessage(): void;
    window: ConsoleWindow;
    __mcpGetConsoleMessages(options: object): Iterable<ConsoleMessage>;
};
type DialogWindow = {
    alert(): undefined;
    confirm(): string;
    prompt(message?: string, defaultValue?: string): string;
    addEventListener(): void;
    dispatchEvent(): void;
    postMessage(): void;
    __mcpHandleDialog(options: { action: string; promptText?: string }): { message: string; defaultValue: string; truncated: boolean };
};
type NetworkRecord = { type: string; url: string; truncated?: boolean };
type NetworkWindow = {
    addEventListener(): void;
    postMessage(): void;
    fetch(url?: string): Promise<{ status: number; statusText: string }>;
    window: NetworkWindow;
    __mcpGetNetworkRequests(options: { type: string }): NetworkRecord[];
};
type TraceEvent = { type: string; value?: string; oldValue?: string; truncated?: boolean };
type TraceWindow = {
    CSS: { escape: StringConstructor };
    addEventListener(): void;
    postMessage(): void;
    observe(records: object[]): void;
    __mcpStartTrace(options: object): { id: string };
    __mcpStopTrace(options: { id: string }): { events: TraceEvent[] };
};

test("console capture is cut on a code point", () => {
    const context = {
        console: { log() {}, warn() {}, error() {}, info() {}, debug() {} } as FakeConsole,
        window: { addEventListener() {}, postMessage() {} } as ConsoleWindow,
        Date, JSON, RegExp, String, Set,
    };
    context.window.window = context.window;
    vm.runInNewContext(extensionSource("console-interceptor.js"), context);

    context.console.log(straddling(8192));
    context.console.log({ nested: straddling(512) });
    context.console.log(Object.assign(new Error("m"), { stack: "" }), straddling(512));
    const messages = Array.from(context.window.__mcpGetConsoleMessages({}));

    assert.equal(messages[0].text, "x".repeat(8191));
    assert.equal(messages[0].truncated, true);
    assert.equal(messages[1].text, `{"nested":"${"x".repeat(511)}"}`);
    for (const message of messages) assert.ok(message.text.isWellFormed());
});

test("console error stacks are cut on a code point", () => {
    const context = {
        console: { log() {}, warn() {}, error() {}, info() {}, debug() {} } as FakeConsole,
        window: { addEventListener() {}, postMessage() {} } as ConsoleWindow,
        Date, JSON, RegExp, String, Set, Error,
    };
    context.window.window = context.window;
    vm.runInNewContext(extensionSource("console-interceptor.js"), context);
    const error = new Error("boom");
    error.stack = straddling(2048);

    context.console.error(error);
    const [message] = Array.from(context.window.__mcpGetConsoleMessages({}));

    assert.ok(message.text.isWellFormed());
    assert.equal(message.text, `Error: boom\n${"x".repeat(2047)}`);
});

test("dialog text is cut on a code point", () => {
    const native = { alert: () => undefined, confirm: () => "native", prompt: () => "native" };
    const window = { ...native, addEventListener() {}, dispatchEvent() {}, postMessage() {} } as DialogWindow;
    vm.runInNewContext(extensionSource("dialog-interceptor.js"), { window, Date, Event, setTimeout: () => 0, clearTimeout() {} });

    window.__mcpHandleDialog({ action: "accept", promptText: "ok" });
    window.prompt(straddling(4096), straddling(4096));
    const result = window.__mcpHandleDialog({ action: "dismiss" });

    assert.equal(result.message, "x".repeat(4095));
    assert.equal(result.defaultValue, "x".repeat(4095));
    assert.equal(result.truncated, true);
});

test("network capture is cut on a code point", async () => {
    let observer: (list: { getEntries(): object[] }) => void;
    class PerformanceObserver {
        constructor(callback: typeof observer) { observer = callback; }
        observe() {}
        takeRecords() { return []; }
    }
    class XMLHttpRequest {
        declare readyState: number;
        declare onEnd: () => void;
        open(method: string, url: string): void;
        open() { this.readyState = 1; }
        send() {}
        addEventListener(type: string, listener: () => void) { this.onEnd = listener; }
    }
    const window = {
        addEventListener() {},
        postMessage() {},
        fetch: async () => ({ status: 200, statusText: "OK" }),
    } as NetworkWindow;
    window.window = window;
    vm.runInNewContext(extensionSource("network-interceptor.js"), {
        PerformanceObserver, XMLHttpRequest, URL, window,
        location: { origin: "https://example.test" },
        performance: { timeOrigin: 0 },
    });
    const url = straddling(2048);

    const xhr = new XMLHttpRequest();
    xhr.open("GET", url);
    xhr.send();
    Object.assign(xhr, { readyState: 4, status: 200, statusText: "OK", responseType: "", responseText: "" });
    xhr.onEnd();
    await window.fetch(url);
    observer!({ getEntries: () => [{ name: url, initiatorType: "img", startTime: 0, duration: 0 }] });
    const records = [
        ...window.__mcpGetNetworkRequests({ type: "all" }),
        ...window.__mcpGetNetworkRequests({ type: "resource" }),
    ];

    assert.deepEqual(records.map((record) => record.type), ["xhr", "fetch", "resource"]);
    for (const record of records) {
        assert.equal(record.url, "x".repeat(2047), record.type);
        assert.equal(record.truncated, true, record.type);
    }
});

test("trace attribute values are cut on a code point", () => {
    const window = { CSS: { escape: String }, addEventListener() {}, postMessage() {} } as TraceWindow;
    class MutationObserver {
        constructor(callback: TraceWindow["observe"]) { window.observe = callback; }
        observe() {}
        disconnect() {}
    }
    vm.runInNewContext(extensionSource("trace-interceptor.js"), {
        window,
        location: { href: "https://example.test/" },
        history: { pushState() {}, replaceState() {} },
        document: { documentElement: {} },
        MutationObserver,
        Node: { ELEMENT_NODE: 1 },
        setInterval: () => 1,
        clearInterval() {},
    });
    const long = straddling(512);
    const target = {
        nodeType: 1,
        tagName: "DIV",
        id: "",
        classList: [],
        parentElement: null,
        getAttribute: () => long,
    };
    const { id } = window.__mcpStartTrace({});

    window.observe([{ type: "attributes", target, attributeName: "style", oldValue: long }]);
    const [event] = window.__mcpStopTrace({ id }).events.filter((e) => e.type === "dom.mutation");

    assert.equal(event.value, "x".repeat(511));
    assert.equal(event.oldValue, "x".repeat(511));
    assert.equal(event.truncated, true);
});
