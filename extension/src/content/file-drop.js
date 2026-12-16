/**
 * MCPSafari File Drop
 *
 * Dispatches drop_file drag events from the page's world. Page listeners see
 * their own wrappers for a DataTransfer built in the content script's
 * isolated world, so item fixes made there never reach them. Safari mints a
 * FileSystemFileEntry for an in-memory File whose file() rejects with
 * NotFoundError, and Chromium mints none, so while the events run,
 * webkitGetAsEntry answers an entry that resolves the File from getAsFile().
 *
 * Injected at document_start before page scripts run.
 */
(() => {
    if (window.__mcpFileDropLoaded) return;
    window.__mcpFileDropLoaded = true;

    // Chromium gives a File added by script no entry at all, and Safari one
    // whose file() fails, so a page that reads drops through the entry API (a
    // folder-aware uploader) would get nothing. This entry hands it the File.
    /**
     * @param {DataTransferItem} item
     * @param {(this: DataTransferItem) => FileSystemEntry | null} nativeEntry
     */
    function readableEntry(item, nativeEntry) {
        const entry = nativeEntry.call(item);
        if (entry && !entry.isFile) return entry;
        const file = item.getAsFile();
        if (!file) return entry;
        return {
            isFile: true,
            isDirectory: false,
            name: entry ? entry.name : file.name,
            fullPath: entry ? entry.fullPath : `/${file.name}`,
            filesystem: entry ? entry.filesystem : null,
            /** @param {(file: File) => void} onSuccess */
            file(onSuccess) {
                onSuccess(file);
            },
            /**
             * @param {(entry: FileSystemDirectoryEntry) => void} onSuccess
             * @param {(error: DOMException) => void} [onError]
             */
            getParent(onSuccess, onError) {
                if (entry) onSuccess(entry.filesystem.root);
                else if (onError) onError(new DOMException("No parent directory", "NotFoundError"));
            },
        };
    }

    // Runs `dispatch` with every item's webkitGetAsEntry answering a readable
    // entry. On the prototype, and only while the events are dispatched: Chromium
    // hands out a new item object at each `items[i]`, so a property set on one
    // is gone at the next read. The events run synchronously, and a page reads
    // entries in its handler, as a real drop's items empty once it returns.
    /** @param {() => void} dispatch */
    function withReadableEntries(dispatch) {
        const proto = typeof DataTransferItem === "function" ? DataTransferItem.prototype : null;
        const original = proto && Object.getOwnPropertyDescriptor(proto, "webkitGetAsEntry");
        if (!original || typeof original.value !== "function") {
            dispatch();
            return;
        }
        const nativeEntry = original.value;
        Object.defineProperty(proto, "webkitGetAsEntry", {
            ...original,
            /** @this {DataTransferItem} */
            value: function webkitGetAsEntry() {
                return readableEntry(this, nativeEntry);
            },
        });
        try {
            dispatch();
        } finally {
            Object.defineProperty(proto, "webkitGetAsEntry", original);
        }
    }

    // The content script marks the target wherever it found it, which includes
    // inside an open shadow root, and `document.querySelector` does not look
    // there. Each open root is searched in turn, so a drop zone in a web
    // component is found like any other.
    /**
     * @param {string} selector
     * @param {ParentNode} root
     * @returns {Element | null}
     */
    function findMarked(selector, root) {
        const found = root.querySelector(selector);
        if (found) return found;
        for (const element of root.querySelectorAll("*")) {
            if (!element.shadowRoot) continue;
            const inner = findMarked(selector, element.shadowRoot);
            if (inner) return inner;
        }
        return null;
    }

    /** @param {{ marker?: unknown, files: File[] }} params */
    function dropFiles(params) {
        const target = findMarked(`[data-mcp-drop-target="${params.marker}"]`, document);
        if (!target) throw new Error("Drop target not found in page");

        const dataTransfer = new DataTransfer();
        for (const file of params.files) dataTransfer.items.add(file);

        target.scrollIntoView({ behavior: "instant", block: "center" });
        const rect = target.getBoundingClientRect();
        // Composed, as a real drop is: without it the events stop at the edge
        // of a shadow root, and a listener on its host never sees the drop.
        // This file cannot read the content scripts' event helper; all three
        // events bubble and can be cancelled, so the flags are written out.
        const baseOpts = {
            bubbles: true,
            cancelable: true,
            composed: true,
            view: window,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
            dataTransfer,
        };
        withReadableEntries(() => {
            for (const type of ["dragenter", "dragover", "drop"]) {
                target.dispatchEvent(new DragEvent(type, baseOpts));
            }
        });
        return { dropped: params.files.length };
    }

    window.addEventListener("message", (event) => {
        const message = event.data;
        if (event.source !== window || message?.source !== "tabdeputyContent") return;
        if (message.type !== "drop_files") return;

        let reply;
        try {
            reply = { data: dropFiles(message.params || {}) };
        } catch (error) {
            reply = { error: /** @type {Error} */ (error).message };
        }
        window.postMessage({ source: "tabdeputyPage", id: message.id, ...reply }, "*");
    });
})();
