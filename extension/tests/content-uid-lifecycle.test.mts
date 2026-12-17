import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mts";

const source = contentScriptSource();

const ELEMENT_NODE = 1;

type FakeNode = {
    nodeType: number;
    tagName: string;
    attributes: Record<string, string>;
    hidden: boolean;
    id: string;
    childNodes: FakeNode[];
    readonly children?: FakeNode[];
    textContent: string;
    isConnected?: boolean;
    getAttribute(name: string): string | null;
    getBoundingClientRect(): { x: number; y: number; width: number; height: number };
    scrollIntoView(): void;
    focus(): void;
    dispatchEvent(): boolean;
};
type Registration = { target: object; token: string };
type Response = { errorCode?: string; recoveryAction?: string; [key: string]: unknown };
type Listener = (message: { action: string; params: object }, sender: object, sendResponse: (response: Response) => void) => void;

function el(tag: string, id?: string): FakeNode {
    const node: FakeNode = {
        nodeType: ELEMENT_NODE,
        tagName: tag.toUpperCase(),
        attributes: {},
        hidden: false,
        id: id || "",
        childNodes: [],
        textContent: "",
        getAttribute: () => null,
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 10 }),
        scrollIntoView() {},
        focus() {},
        dispatchEvent() { return true; },
    };
    Object.defineProperty(node, "children", {
        get: () => node.childNodes.filter((c) => c.nodeType === ELEMENT_NODE),
    });
    return node;
}

// Drives collection by hand: nothing here is left to a real GC.
function loadContent(body: FakeNode) {
    let listener: Listener;
    const registrations: Registration[] = [];
    let finalizerCallback: (token: string) => void;
    const collected = new Set<object>();

    class ControlledWeakRef {
        declare target: object;
        constructor(target: object) { this.target = target; }
        deref() { return collected.has(this.target) ? undefined : this.target; }
    }

    class ControlledFinalizationRegistry {
        constructor(callback: (token: string) => void) { finalizerCallback = callback; }
        register(target: object, token: string) { registrations.push({ target, token }); }
    }

    vm.runInNewContext(source, {
        browser: { runtime: { onMessage: { addListener: (fn: Listener) => { listener = fn; } } } },
        document: {
            body,
            documentElement: body,
            activeElement: null,
            getElementById: () => null,
            querySelector: () => null,
            querySelectorAll: () => [],
            createTreeWalker(root: FakeNode, _show: number, filter: { acceptNode(node: FakeNode): number }) {
                const queue = [...root.childNodes];
                return {
                    nextNode() {
                        while (queue.length) {
                            const n = queue.shift()!;
                            if (filter.acceptNode(n) === 1) return n;
                        }
                        return null;
                    },
                };
            },
        },
        Node: { ELEMENT_NODE, TEXT_NODE: 3 },
        NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
        WeakRef: ControlledWeakRef,
        FinalizationRegistry: ControlledFinalizationRegistry,
        setTimeout,
        clearTimeout,
        window: {
            addEventListener: () => {},
            removeEventListener: () => {},
            postMessage: () => {},
            innerHeight: 800,
            getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
        },
    });

    return {
        call: (action: string, params: object) => new Promise<Response>((r) => listener({ action, params }, {}, r)),
        registrations,
        collect: (node: object) => collected.add(node),
        runFinalizer: (token: string) => finalizerCallback(token),
    };
}

const uidFor = (registrations: Registration[], node: object) =>
    registrations.find((r) => r.target === node)?.token;

test("every minted uid is registered for cleanup", async () => {
    const first = el("button");
    const second = el("button");
    const body = el("body");
    body.childNodes = [first, second];
    const { call, registrations } = loadContent(body);

    await call("snapshot", {});

    // Registered against the element, so the token is dropped when it goes.
    assert.equal(registrations.length, 3, "body and both buttons");
    for (const node of [body, first, second]) {
        // Frame-qualified: the prefix names the frame that minted the uid.
        assert.match(uidFor(registrations, node) ?? "", /^f\d+e\d+$/);
    }
});

test("a uid whose element was collected stops resolving", async () => {
    const button = el("button");
    const body = el("body");
    body.childNodes = [button];
    const { call, registrations, collect, runFinalizer } = loadContent(body);

    await call("snapshot", {});
    const uid = uidFor(registrations, button);

    collect(button);
    runFinalizer(uid!);

    const response = await call("click", { uid });
    assert.equal(response.errorCode, "stale_uid");
});

test("a uid whose element the page removed is stale even while something still holds it", async () => {
    // A framework's cache keeps a removed node alive, so it is not collected;
    // it is simply no longer in the document.
    const button = el("button");
    const field = el("input");
    const body = el("body");
    body.childNodes = [button, field];
    const { call, registrations } = loadContent(body);

    await call("snapshot", {});
    const buttonUid = uidFor(registrations, button);
    const fieldUid = uidFor(registrations, field);
    button.isConnected = false;
    field.isConnected = false;

    for (const [action, params] of [
        ["click", { uid: buttonUid }],
        ["hover", { uid: buttonUid }],
        ["type_text", { uid: fieldUid, text: "x" }],
        ["scroll", { uid: buttonUid, direction: "down" }],
    ] as [string, object][]) {
        const response = await call(action, params);
        assert.equal(response.errorCode, "stale_uid", action);
        assert.equal(response.recoveryAction, "take_snapshot", action);
    }

    button.isConnected = true;
    assert.notEqual((await call("click", { uid: buttonUid })).errorCode, "stale_uid", "a connected element resolves");
});

test("a collected element is swept on read even before the finalizer runs", async () => {
    // Finalization is not prompt, so the read path cannot assume it has happened.
    const button = el("button");
    const body = el("body");
    body.childNodes = [button];
    const { call, registrations, collect } = loadContent(body);

    await call("snapshot", {});
    const uid = uidFor(registrations, button);

    collect(button);

    const response = await call("click", { uid });
    assert.equal(response.errorCode, "stale_uid");
});
