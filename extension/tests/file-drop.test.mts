import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { extensionSource } from "./helpers/extension-sources.mts";

const source = extensionSource("file-drop.js");

type FakeFileEntry = {
    isFile: boolean;
    isDirectory: boolean;
    name: string;
    fullPath: string;
    filesystem: { root: { isDirectory: boolean; fullPath: string } };
    file(onSuccess: (file: File) => void, onError: (error: Error) => void): void;
    getParent(onSuccess: (entry: unknown) => void, onError: (error: Error) => void): void;
};

type EntryFor = (file: File) => FakeFileEntry | null;

// Safari mints an entry for an in-memory File whose file() rejects, which is
// the behavior the script papers over.
function brokenEntry(file: File): FakeFileEntry {
    return {
        isFile: true,
        isDirectory: false,
        name: file.name,
        fullPath: `/${file.name}`,
        filesystem: { root: { isDirectory: true, fullPath: "/" } },
        file(_onSuccess: (file: File) => void, onError: (error: Error) => void) {
            onError(new Error("NotFoundError: Path does not exist"));
        },
        getParent(_onSuccess: (entry: unknown) => void, onError: (error: Error) => void) {
            onError(new Error("NotFoundError: Path does not exist"));
        },
    };
}

// The entry API lives on the prototype, as in browsers.
class FakeDataTransferItem {
    declare kind: string;
    declare file: File;
    declare entryFor: EntryFor;
    constructor(file: File, entryFor: EntryFor) {
        this.kind = "file";
        this.file = file;
        this.entryFor = entryFor;
    }
    getAsFile() {
        return this.file;
    }
    webkitGetAsEntry() {
        return this.entryFor(this.file);
    }
}

// Like Chromium, every read of `items` hands out new item objects, so a
// property set on one is gone at the next read.
class FakeDataTransfer {
    declare fileList: File[];
    declare entryFor: EntryFor;
    constructor(entryFor: EntryFor = brokenEntry) {
        this.fileList = [];
        this.entryFor = entryFor;
    }
    get items() {
        const items: FakeDataTransferItem[] & { add?: (file: File) => number } = this.fileList.map((file) => new FakeDataTransferItem(file, this.entryFor));
        items.add = (file: File) => this.fileList.push(file);
        return items;
    }
    get files() {
        return [...this.fileList];
    }
}

class FakeEvent {
    declare type: string;
    declare clientX: number;
    declare clientY: number;
    declare bubbles: boolean;
    declare cancelable: boolean;
    declare composed: boolean;
    declare dataTransfer: FakeDataTransfer;
    constructor(type: string, options: object = {}) {
        this.type = type;
        Object.assign(this, options);
    }
}

type FakeTarget = {
    events: FakeEvent[];
    entries: any[][];
    scrollIntoView(): void;
    getBoundingClientRect(): { left: number; top: number; width: number; height: number };
    dispatchEvent(event: FakeEvent): boolean;
};

type FakeRoot = {
    querySelector(selector: string): FakeTarget | null | undefined;
    querySelectorAll(selector: string): { shadowRoot: FakeRoot | null }[];
};

type BridgeMessage = { source: unknown; data: { source: string; id: string; type: string; params: DropParams } };
type DropParams = { marker: string; files: File[] };
type BridgeReply = { source: string; id: string; error?: string; data: { dropped: number } };

// Records each event, and the entries a page handler reads during it.
function makeTarget(): FakeTarget {
    return {
        events: [],
        entries: [],
        scrollIntoView() {},
        getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 50 }),
        dispatchEvent(event: FakeEvent) {
            this.events.push(event);
            this.entries.push(event.dataTransfer.items.map((item) => {
                try {
                    return item.webkitGetAsEntry();
                } catch (error) {
                    return error;
                }
            }));
            return true;
        },
    };
}

// Loads file-drop.js and returns a function that posts a bridge request and
// resolves with the page's reply.
function loadFileDrop(
    { target, DataTransfer = FakeDataTransfer, document }: { target?: FakeTarget; DataTransfer?: typeof FakeDataTransfer; document?: FakeRoot } = {}
) {
    let onMessage: (event: BridgeMessage) => void;
    const replies: BridgeReply[] = [];
    const window = {
        addEventListener: (_type: string, fn: (event: BridgeMessage) => void) => { onMessage = fn; },
        postMessage: (message: BridgeReply) => replies.push(message),
    };

    vm.runInNewContext(source, {
        window,
        document: document || {
            querySelector: (selector: string) => (selector.includes("marker-1") ? target : null),
            querySelectorAll: () => [],
        } satisfies FakeRoot,
        DataTransfer,
        DataTransferItem: FakeDataTransferItem,
        DOMException,
        DragEvent: FakeEvent,
    });

    return (params: DropParams) => {
        onMessage({ source: window, data: { source: "tabdeputyContent", id: "req", type: "drop_files", params } });
        return replies.pop()!;
    };
}

const PNG = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
const TXT = new File(["hi"], "note.txt", { type: "text/plain" });

test("drop dispatches dragenter, dragover, drop with entries that resolve the files", async () => {
    const target = makeTarget();
    const request = loadFileDrop({ target });

    const reply = request({ marker: "marker-1", files: [PNG, TXT] });

    assert.equal(reply.source, "tabdeputyPage");
    assert.equal(reply.id, "req");
    assert.equal(reply.error, undefined);
    assert.equal(reply.data.dropped, 2);
    assert.deepEqual(target.events.map((event) => event.type), ["dragenter", "dragover", "drop"]);
    const { dataTransfer } = target.events[2];
    assert.equal(target.events[2].clientX, 60);
    assert.equal(target.events[2].clientY, 45);
    assert.deepEqual(dataTransfer.files.map((file) => file.name), ["shot.png", "note.txt"]);

    for (const [index, entry] of target.entries[2].entries()) {
        assert.equal(entry.isFile, true);
        assert.equal(entry.isDirectory, false);
        assert.equal(entry.name, dataTransfer.files[index].name);
        assert.equal(entry.fullPath, `/${entry.name}`);
        const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
        assert.equal(file, dataTransfer.files[index]);
        const parent = await new Promise((resolve, reject) => entry.getParent(resolve, reject));
        assert.equal(parent, entry.filesystem.root);
    }
});

test("drop still dispatches when the native entry API throws", () => {
    const target = makeTarget();
    class ThrowingDataTransfer extends FakeDataTransfer {
        constructor() {
            super(() => { throw new Error("entry unavailable"); });
        }
    }
    const request = loadFileDrop({ target, DataTransfer: ThrowingDataTransfer });

    const reply = request({ marker: "marker-1", files: [PNG] });

    assert.equal(reply.data.dropped, 1);
    assert.deepEqual(target.events.map((event) => event.type), ["dragenter", "dragover", "drop"]);
    assert.match(String(target.entries[2][0]), /entry unavailable/);
});

test("a file the browser gives no entry gets one, as Chromium does for script-made drops", async () => {
    const target = makeTarget();
    class NullEntryDataTransfer extends FakeDataTransfer {
        constructor() {
            super(() => null);
        }
    }
    const request = loadFileDrop({ target, DataTransfer: NullEntryDataTransfer });

    request({ marker: "marker-1", files: [PNG] });

    const entry = target.entries[2][0] as FakeFileEntry;
    assert.equal(entry.isFile, true);
    assert.equal(entry.name, "shot.png");
    assert.equal(entry.fullPath, "/shot.png");
    assert.equal(await new Promise((resolve, reject) => entry.file(resolve, reject)), PNG);
    await assert.rejects(new Promise((resolve, reject) => entry.getParent(resolve, reject)), /NotFoundError/);
});

test("the entry API is the browser's own again once the drop is over", () => {
    const target = makeTarget();
    const before = Object.getOwnPropertyDescriptor(FakeDataTransferItem.prototype, "webkitGetAsEntry");
    const request = loadFileDrop({ target });

    request({ marker: "marker-1", files: [PNG] });

    assert.equal(target.entries[2][0].file.length, 1, "patched during the drop");
    assert.deepEqual(Object.getOwnPropertyDescriptor(FakeDataTransferItem.prototype, "webkitGetAsEntry"), before);
});

test("drop finds a target inside an open shadow root, however deeply nested", () => {
    const target = makeTarget();
    const find = (marked: FakeTarget | null) => (selector: string) => (selector.includes("marker-1") ? marked : null);
    const inner = { querySelector: find(target), querySelectorAll: () => [] };
    const middle = { querySelector: find(null), querySelectorAll: () => [{ shadowRoot: inner }] };
    const document = {
        querySelector: find(null),
        querySelectorAll: () => [{ shadowRoot: null }, { shadowRoot: middle }],
    };
    const request = loadFileDrop({ document });

    const reply = request({ marker: "marker-1", files: [PNG] });

    assert.equal(reply.error, undefined);
    assert.equal(reply.data.dropped, 1);
    assert.deepEqual(target.events.map((event) => event.type), ["dragenter", "dragover", "drop"]);
});

test("a drop inside a shadow root reaches a listener on its host", () => {
    // The drop zone is in a component's shadow root; the page's handler is on
    // the host. The events get across only if they are composed.
    const reachedHost: string[] = [];
    const target = makeTarget();
    target.dispatchEvent = function (this: FakeTarget, event: FakeEvent) {
        this.events.push(event);
        if (event.bubbles && event.composed) reachedHost.push(event.type);
        return true;
    };
    const request = loadFileDrop({ target });

    request({ marker: "marker-1", files: [PNG] });

    assert.deepEqual(reachedHost, ["dragenter", "dragover", "drop"]);
    assert.ok(target.events.every((event) => event.bubbles && event.cancelable));
});

test("drop reports a missing target instead of dispatching", () => {
    const target = makeTarget();
    const request = loadFileDrop({ target });

    const reply = request({ marker: "other", files: [PNG] });

    assert.equal(reply.error, "Drop target not found in page");
    assert.equal(target.events.length, 0);
});
