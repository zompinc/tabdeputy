/**
 * MCPSafari Console Interceptor
 *
 * Patches console methods to capture messages for the read_console tool.
 * Injected at document_start before page scripts run.
 */
(() => {
    if (window.__mcpConsoleInterceptorLoaded) return;
    window.__mcpConsoleInterceptorLoaded = true;

    /**
     * @typedef {{ level: string, timestamp: number, text: string, truncated: boolean }} ConsoleMessage
     */

    const MAX_MESSAGES = 1000;
    /** @type {ConsoleMessage[]} */
    const messages = [];
    const MAX_TEXT = 8192;
    const MAX_ERROR_STACK = 2048;

    // A cut that ends between the halves of a surrogate pair leaves text that
    // is not valid Unicode. This file runs in the page's world and cannot read
    // content-core.js, which carries the same text; Tests/safe-truncation.test.mjs
    // fails if the copies drift, so change them together.
    //
    // BEGIN safe-truncate
    /**
     * @param {string} text
     * @param {number} max
     */
    function clipText(text, max) {
        if (text.length <= max) return text;
        const end = (text.charCodeAt(max - 1) & 0xFC00) === 0xD800 ? max - 1 : max;
        return text.slice(0, end);
    }
    // END safe-truncate

    // `JSON.stringify` has nothing to say about an Error (its fields are not
    // enumerable, so it writes `{}`), which turned `console.error(err)` and
    // every unhandled rejection into an empty message. The tag test rather than
    // `instanceof` because the error may come from another realm, a frame's own.
    /**
     * @param {unknown} value
     * @returns {value is Error}
     */
    function isError(value) {
        if (value instanceof Error) return true;
        const tag = Object.prototype.toString.call(value);
        return tag === "[object Error]" || tag === "[object DOMException]";
    }

    // Safari's `stack` is frames only, Chrome's opens with the message, so the
    // header is added when it is missing and not repeated when it is there.
    /**
     * @param {Error} error
     * @param {() => void} markCut
     */
    function describeError(error, markCut) {
        const name = String(error.name || "Error");
        const message = String(error.message ?? "");
        const header = clipText(message ? `${name}: ${message}` : name, 1024);
        const stack = typeof error.stack === "string" ? error.stack : "";
        const frames = (stack.startsWith(header) ? stack.slice(header.length) : stack).replace(/^\n/, "");
        if (frames.length > MAX_ERROR_STACK) markCut();
        return frames ? `${header}\n${clipText(frames, MAX_ERROR_STACK)}` : header;
    }

    // What JSON would drop or throw on, written so a reader sees that something
    // was there: a function, a symbol, a BigInt, an Error nested in an object.
    /**
     * @param {unknown} item
     * @param {() => void} markCut
     * @returns {unknown}
     */
    function describeNonJson(item, markCut) {
        if (typeof item === "function") return `[Function ${item.name || "anonymous"}]`;
        if (typeof item === "symbol") return String(item);
        if (typeof item === "bigint") return `${item}n`;
        if (item && typeof item === "object" && isError(item)) return describeError(item, markCut);
        return item;
    }

    /** @param {unknown[]} args */
    function captureText(args) {
        let truncated = args.length > 16;
        let visits = 0;
        const markCut = () => { truncated = true; };
        const parts = args.slice(0, 16).map((value) => {
            try {
                if (typeof value === "string") {
                    if (value.length > MAX_TEXT) truncated = true;
                    return clipText(value, MAX_TEXT);
                }
                // JSON.stringify(undefined) is undefined, which join() would
                // render as nothing at all.
                if (value === undefined) return "undefined";
                const plain = describeNonJson(value, markCut);
                if (typeof plain === "string") return plain;
                return JSON.stringify(plain, (_key, item) => {
                    if (++visits > 128) throw new Error("capture budget");
                    if (typeof item === "string" && item.length > 512) {
                        truncated = true;
                        return clipText(item, 512);
                    }
                    return describeNonJson(item, markCut);
                }) ?? "[unserializable or oversized value]";
            } catch { truncated = true; return "[unserializable or oversized value]"; }
        });
        const text = parts.join(" ");
        return { text: clipText(text, MAX_TEXT), truncated: truncated || text.length > MAX_TEXT };
    }

    const levels = /** @type {const} */ (["log", "warn", "error", "info", "debug"]);
    /** @type {Record<string, (...args: unknown[]) => void>} */
    const originals = {};

    /**
     * @param {string} level
     * @param {string} text
     * @param {number} timestamp
     */
    function recordTraceEvent(level, text, timestamp) {
        try {
            if (typeof window.__mcpRecordTraceEvent === "function") {
                window.__mcpRecordTraceEvent(`console.${level}`, {
                    level,
                    message: text,
                }, timestamp);
            }
        } catch (_) { /* trace capture must not affect console behavior */ }
    }

    for (const level of levels) {
        originals[level] = console[level].bind(console);
        console[level] = (/** @type {unknown[]} */ ...args) => {
            // Call the original
            originals[level](...args);

            // Capture the message
            if (messages.length >= MAX_MESSAGES) {
                messages.shift();
            }
            const message = {
                level,
                timestamp: Date.now(),
                ...captureText(args),
            };
            messages.push(message);
            recordTraceEvent(level, message.text, message.timestamp);
        };
    }

    // Capture unhandled errors
    window.addEventListener("error", (event) => {
        if (messages.length >= MAX_MESSAGES) messages.shift();
        const message = {
            level: "error",
            timestamp: Date.now(),
            ...captureText([`Uncaught ${event.error ? event.error.stack || event.error.message : event.message}`]),
        };
        messages.push(message);
        recordTraceEvent("error", message.text, message.timestamp);
    });

    // Capture unhandled promise rejections
    window.addEventListener("unhandledrejection", (event) => {
        if (messages.length >= MAX_MESSAGES) messages.shift();
        const message = {
            level: "error",
            timestamp: Date.now(),
            ...captureText(["Unhandled Promise Rejection:", event.reason]),
        };
        messages.push(message);
        recordTraceEvent("error", message.text, message.timestamp);
    });

    // API for content script to read messages
    // Numbers for the background, which filters by a pattern itself and then
    // clears exactly the messages it reported.
    /** @type {WeakMap<ConsoleMessage, number>} */
    const messageIds = new WeakMap();
    let nextMessageId = 1;
    /** @param {ConsoleMessage} message */
    function idOf(message) {
        if (!messageIds.has(message)) messageIds.set(message, nextMessageId++);
        return messageIds.get(message);
    }

    /**
     * What the content script asks for; it arrives in a page message.
     * @typedef {{ pattern?: unknown, clearIds?: unknown, level?: unknown, clear?: unknown, includeIds?: unknown }} ConsoleQuery
     */

    window.__mcpGetConsoleMessages = (/** @type {ConsoleQuery} */ params = {}) => {
        // A pattern is not run here, on the unredacted text: which messages
        // came back would tell whoever chose it whether a secret matched. The
        // extension filters the text it will report.
        if (params.pattern) {
            throw new Error("pattern is applied by the extension, not by the page capture.");
        }
        if (Array.isArray(params.clearIds)) {
            const gone = new Set(params.clearIds);
            for (let i = messages.length - 1; i >= 0; i--) {
                if (messageIds.has(messages[i]) && gone.has(messageIds.get(messages[i]))) messages.splice(i, 1);
            }
            return [];
        }
        let filtered = [...messages];

        if (params.level && params.level !== "all") {
            filtered = filtered.filter((m) => m.level === params.level);
        }

        if (params.clear) {
            // Clear exactly what this call returned, so a level- or pattern-filtered
            // read never discards messages the caller never saw.
            const returned = new Set(filtered);
            for (let i = messages.length - 1; i >= 0; i--) {
                if (returned.has(messages[i])) {
                    messages.splice(i, 1);
                }
            }
        }

        return params.includeIds ? filtered.map((message) => ({ ...message, id: idOf(message) })) : filtered;
    };

    window.addEventListener("message", (event) => {
        const message = event.data;
        if (event.source !== window || message?.source !== "tabdeputyContent") return;
        if (message.type !== "get_console_messages") return;

        try {
            window.postMessage({
                source: "tabdeputyPage", id: message.id,
                data: /** @type {NonNullable<Window["__mcpGetConsoleMessages"]>} */ (window.__mcpGetConsoleMessages)(message.params || {}),
            }, "*");
        } catch (error) {
            window.postMessage({ source: "tabdeputyPage", id: message.id, error: String(/** @type {Error} */ (error).message || error) }, "*");
        }
    });
})();
