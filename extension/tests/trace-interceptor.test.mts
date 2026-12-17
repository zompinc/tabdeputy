import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { extensionSource } from "./helpers/extension-sources.mts";

const source = extensionSource("trace-interceptor.js");

type FakeElement = {
    nodeType: number;
    readonly tagName: string;
    id: string;
    attributes?: Record<string, string>;
    classList: string[];
    parentElement: null;
    labels?: { textContent: string }[];
    getAttribute(name: string): string | null;
};
type FakeMutation = { type: string; target: FakeElement; attributeName: string; oldValue: string | null };
type MutationCallback = (mutations: FakeMutation[]) => void;
type TraceEvent = { type: string; attribute?: string; value?: string; oldValue?: string; valueOmitted?: boolean; truncated?: boolean };
type Trace = { id: string; events: TraceEvent[]; truncated: boolean; error?: string };
type TraceWindow = {
    CSS: { escape: (value: string) => string };
    addEventListener(): void;
    postMessage(): void;
    __observerCallback: MutationCallback;
    __mcpStartTrace(options: { id?: string; eventTypes?: string[] }): { id: string };
    __mcpStopTrace(query: { id: string }): Trace;
    __mcpRecordTraceEvent(type: string, detail: object): void;
};
type FakePage = { observing: number; polls: Map<number, () => void>; nextTimer: number; mutate: MutationCallback };

function loadInterceptor() {
    const location = { href: "https://example.test/" };
    const window = {
        CSS: { escape: String },
        addEventListener() {},
        postMessage() {},
    } as Partial<TraceWindow> as TraceWindow;

    class MutationObserver {
        constructor(callback: MutationCallback) { window.__observerCallback = callback; }
        observe() {}
        disconnect() {}
    }

    vm.runInNewContext(source, {
        window,
        location,
        history: { pushState() {}, replaceState() {} },
        document: { documentElement: {} },
        MutationObserver,
        Node: { ELEMENT_NODE: 1 },
        setInterval: () => 1,
        clearInterval() {},
    });

    return window;
}

/** The interceptor on a clock the test moves, with its poll and observer counted. */
function loadWithClock() {
    const clock = { now: 1_700_000_000_000 };
    const page = { observing: 0, polls: new Map<number, () => void>(), nextTimer: 1 } as FakePage;
    const window = { CSS: { escape: String }, addEventListener() {}, postMessage() {} } as Partial<TraceWindow> as TraceWindow;
    class MutationObserver {
        constructor(callback: MutationCallback) { page.mutate = callback; }
        observe() { page.observing += 1; }
        disconnect() { page.observing -= 1; }
    }
    vm.runInNewContext(source, {
        window,
        location: { href: "https://example.test/" },
        history: { pushState() {}, replaceState() {} },
        document: { documentElement: {} },
        MutationObserver,
        Node: { ELEMENT_NODE: 1 },
        Date: { now: () => clock.now },
        setInterval: (callback: () => void) => {
            const timer = page.nextTimer++;
            page.polls.set(timer, callback);
            return timer;
        },
        clearInterval: (timer: number) => page.polls.delete(timer),
    });
    /** Moves the clock on and runs the poll once, as it would run by then. */
    const advance = (ms: number) => {
        clock.now += ms;
        for (const poll of [...page.polls.values()]) poll();
    };
    return { window, page, advance };
}

const MINUTE = 60_000;

// A trace runs until the server that started it stops it. A server cancelled,
// cut off or killed mid-call never does, and the trace's observer then costs
// every DOM change in the user's tab until it navigates.
test("a trace nothing stops ends by itself, taking its observer and poll with it", () => {
    const { window, page, advance } = loadWithClock();
    const { id } = window.__mcpStartTrace({});
    assert.equal(page.observing, 1);
    assert.equal(page.polls.size, 1);

    advance(9 * MINUTE);
    assert.equal(page.observing, 1, "a trace still inside its lifetime keeps running");

    advance(MINUTE);
    assert.equal(page.observing, 0);
    assert.equal(page.polls.size, 0);
    const stopped = window.__mcpStopTrace({ id });
    assert.equal(stopped.events.length, 0);
    assert.match(stopped.error!, /10-minute/);
});

test("an expired trace leaves a newer one running", () => {
    const { window, page, advance } = loadWithClock();
    const old = window.__mcpStartTrace({ id: "old" });
    advance(8 * MINUTE);
    const fresh = window.__mcpStartTrace({ id: "fresh" });

    advance(3 * MINUTE);

    assert.match(window.__mcpStopTrace({ id: old.id }).error!, /10-minute/);
    assert.equal(page.observing, 1);
    assert.equal(window.__mcpStopTrace({ id: fresh.id }).error, undefined);
    assert.equal(page.observing, 0);
});

test("DOM changes are not examined once no running trace can take them", () => {
    const { window, page } = loadWithClock();
    let examined = 0;
    const target = {
        nodeType: 1,
        get tagName() { examined += 1; return "DIV"; },
        id: "",
        classList: [],
        parentElement: null,
        getAttribute() { examined += 1; return "x"; },
    };
    const mutation = { type: "attributes", target, attributeName: "class", oldValue: "y" };

    // A trace that only wants network events.
    const network = window.__mcpStartTrace({ eventTypes: ["network.fetch"] });
    page.mutate([mutation]);
    assert.equal(examined, 0);
    window.__mcpStopTrace({ id: network.id });

    // A trace that has filled up.
    const full = window.__mcpStartTrace({});
    for (let index = 0; index <= 1000; index += 1) window.__mcpRecordTraceEvent("network.fetch", { index });
    examined = 0;
    page.mutate([mutation]);
    assert.equal(examined, 0);
    assert.equal(window.__mcpStopTrace({ id: full.id }).truncated, true);
});

test("eventTypes filters before the trace event cap", () => {
    const window = loadInterceptor();
    const { id } = window.__mcpStartTrace({ eventTypes: ["network.fetch"] });

    for (let index = 0; index <= 1000; index += 1) {
        window.__mcpRecordTraceEvent("dom.mutation", { index });
    }
    window.__mcpRecordTraceEvent("network.fetch", { url: "https://example.test/data" });

    const trace = window.__mcpStopTrace({ id });
    assert.equal(trace.truncated, false);
    assert.deepEqual(
        Array.from(trace.events, ({ type }) => type),
        ["network.fetch"]
    );
});

// ─── Attribute mutations ─────────────────────────────────────────────

function fakeNode(tag: string, attributes: Record<string, string> = {}, id = ""): FakeElement {
    return {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        id,
        attributes,
        classList: [],
        parentElement: null,
        getAttribute(name: string) {
            return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null;
        },
    };
}

function traceMutations(mutations: FakeMutation[]) {
    const window = loadInterceptor();
    const { id } = window.__mcpStartTrace({});
    window.__observerCallback(mutations);
    return window.__mcpStopTrace({ id }).events.filter((event) => event.type === "dom.mutation");
}

function attributeMutation(target: FakeElement, attributeName: string, oldValue: string | null): FakeMutation {
    return { type: "attributes", target, attributeName, oldValue };
}

test("a typed password mirrored into the value attribute is not recorded", () => {
    // Frameworks sync what a user types into `value`, so both the old and the
    // new value are the secret.
    const input = fakeNode("input", { type: "text", value: "hunter2" });

    const [event] = traceMutations([attributeMutation(input, "value", "hunter")]);

    assert.equal(event.attribute, "value");
    assert.equal(event.valueOmitted, true);
    assert.equal("value" in event, false);
    assert.equal("oldValue" in event, false);
    assert.doesNotMatch(JSON.stringify(event), /hunter/);
});

test("checked is never recorded either", () => {
    const box = fakeNode("input", { type: "checkbox", checked: "" });

    const [event] = traceMutations([attributeMutation(box, "checked", null)]);

    assert.equal(event.valueOmitted, true);
    assert.equal("value" in event, false);
});

test("no attribute of a sensitive input is recorded", () => {
    const password = fakeNode("input", { type: "password", title: "my secret phrase", "data-x": "y" });
    const otp = fakeNode("input", { type: "text", autocomplete: "one-time-code", title: "123456" });
    const named = fakeNode("input", { type: "text", name: "cardCvv", title: "737" });

    const events = traceMutations([
        attributeMutation(password, "title", "old secret phrase"),
        attributeMutation(otp, "title", "12345"),
        attributeMutation(named, "title", "73"),
    ]);

    assert.equal(events.length, 3);
    for (const event of events) {
        assert.equal(event.valueOmitted, true);
        assert.equal("value" in event, false);
        assert.equal("oldValue" in event, false);
    }
});

test("a field is recognised by its placeholder, title and label text, and by card and key names", () => {
    const placeholder = fakeNode("input", { type: "text", name: "field7", placeholder: "Card number", title: "x" });
    const titled = fakeNode("input", { type: "text", name: "field8", title: "Your API key" });
    const labelled = fakeNode("input", { type: "text", name: "field9", title: "x" });
    labelled.labels = [{ textContent: "Social security number" }];
    const named = fakeNode("input", { type: "text", name: "api_key", title: "x" });
    const ordinary = fakeNode("input", { type: "text", name: "nickname", title: "x" });
    ordinary.labels = [{ textContent: "Nickname" }];

    const events = traceMutations([
        attributeMutation(placeholder, "title", "x"),
        attributeMutation(titled, "class", "x"),
        attributeMutation(labelled, "title", "x"),
        attributeMutation(named, "title", "x"),
        attributeMutation(ordinary, "title", "x"),
    ]);

    assert.deepEqual(Array.from(events, (event) => event.valueOmitted === true), [true, true, true, true, false]);
});

test("ordinary attributes on ordinary elements are still recorded", () => {
    const button = fakeNode("button", { class: "primary active" });

    const [event] = traceMutations([attributeMutation(button, "class", "primary")]);

    assert.equal(event.oldValue, "primary");
    assert.equal(event.value, "primary active");
    assert.equal("valueOmitted" in event, false);
});

test("a recorded attribute value is bounded and says so", () => {
    const long = "x".repeat(5000);
    const div = fakeNode("div", { style: long });

    const [event] = traceMutations([attributeMutation(div, "style", long)]);

    assert.equal(event.value!.length, 512);
    assert.equal(event.oldValue!.length, 512);
    assert.equal(event.truncated, true);
});

test("a secret meta tag or data attribute changing is recorded without its value", () => {
    const meta = fakeNode("meta", { name: "csrf-token", content: "SECRET1" });
    const body = fakeNode("body", { "data-csrf-token": "SECRET2" });
    const events = traceMutations([
        attributeMutation(meta, "content", "OLD1"),
        attributeMutation(body, "data-csrf-token", "OLD2"),
    ]);
    assert.equal(events.length, 2);
    for (const event of events) assert.equal(event.valueOmitted, true);
    assert.doesNotMatch(JSON.stringify(events), /SECRET|OLD/);
});
