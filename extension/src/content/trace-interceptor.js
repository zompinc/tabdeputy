/**
 * MCPSafari Trace Interceptor
 *
 * Captures a short window of page activity for action debugging.
 * Injected in the page's main world so history and network/console patches
 * observe the same JavaScript objects as page code.
 */
(() => {
    if (window.__mcpTraceInterceptorLoaded) return;
    window.__mcpTraceInterceptorLoaded = true;

    const MAX_EVENTS = 1000;
    const URL_POLL_MS = 100;
    // A trace runs until the server that started it stops it, and a server can
    // go away mid-call without doing so. Its observer would then cost every DOM
    // change in the tab until the page navigates, so a trace also ends by itself
    // after this long. That is longer than any call can take: the action, a
    // post-action wait of up to 5 minutes and a trace duration of up to 30
    // seconds.
    const MAX_TRACE_MS = 10 * 60 * 1000;
    /**
     * @typedef {{ type: string, at: number, offset: number, [key: string]: unknown }} TraceEvent
     * @typedef {{
     *   id: unknown,
     *   startTime: number,
     *   startUrl: string,
     *   events: TraceEvent[],
     *   eventTypes: Set<unknown> | null,
     *   truncated: boolean,
     * }} Trace
     * What the content script asks for; it arrives in a page message.
     * @typedef {{ id?: unknown, eventTypes?: unknown }} TraceRequest
     * A node as a mutation reports it, which may or may not be an element.
     * @typedef {Node & Partial<Pick<Element, "id" | "tagName" | "getAttribute">> & { labels?: NodeListOf<HTMLLabelElement> | null }} PageNode
     */
    /** @type {Map<unknown, Trace>} */
    const traces = new Map();
    let traceCounter = 0;
    /** @type {ReturnType<typeof setInterval> | null} */
    let urlTimer = null;
    let lastUrl = location.href;
    /** @type {MutationObserver | null} */
    let domObserver = null;

    function now() {
        return Date.now();
    }

    /** @param {string} value */
    function escapeCss(value) {
        if (window.CSS && typeof window.CSS.escape === "function") {
            return window.CSS.escape(value);
        }
        return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
    }

    /** @param {Node | null} node */
    function selectorFor(node) {
        if (!node || node.nodeType !== Node.ELEMENT_NODE) return null;
        if (/** @type {Element} */ (node).id) return `#${escapeCss(/** @type {Element} */ (node).id)}`;

        const parts = [];
        let current = /** @type {Element | null} */ (node);

        while (current && current.nodeType === Node.ELEMENT_NODE && parts.length < 5) {
            let part = current.tagName.toLowerCase();
            const classes = Array.from(current.classList || []).slice(0, 2);
            if (classes.length > 0) {
                part += classes.map((name) => `.${escapeCss(name)}`).join("");
            }

            const parent = current.parentElement;
            if (parent) {
                const siblings = Array.from(parent.children).filter(
                    (child) => child.tagName === /** @type {Element} */ (current).tagName
                );
                if (siblings.length > 1) {
                    part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
                }
            }

            parts.unshift(part);
            current = parent;
        }

        return parts.join(" > ");
    }

    // --- Attribute values --------------------------------------------

    // Frameworks mirror what a user types into the `value` attribute, so
    // recording old and new values of every attribute change wrote a typed
    // password into the trace. The same rule as the snapshot's redaction, kept
    // here because this file runs in the page's world and cannot read that one.
    // Tests/sensitive-field-rule.test.mjs fails if the two drift apart, so
    // change both together.
    //
    // BEGIN sensitive-field-rule
    const SENSITIVE_AUTOCOMPLETE = new Set([
        "current-password",
        "new-password",
        "one-time-code",
        "cc-number",
        "cc-csc",
        "cc-exp",
        "cc-exp-month",
        "cc-exp-year",
    ]);
    // A name or label is only a hint, so short words must match whole (`pin`
    // is a secret, `shipping` is not) and long ones may sit inside a longer
    // run (`newpassword`, `confirmPassword`).
    const SECRET_HINT_WORDS = new Set([
        "pass", "pwd", "pin", "otp", "cvv", "cvc", "cvn", "cvv2", "cvc2", "ssn", "secret", "token", "2fa",
        "iban", "cardno", "ccnum", "csrf", "xsrf",
    ]);
    // Matched inside the words run together, so `api_key`, `apiKey` and
    // `x-api-key` all read as `apikey`.
    const SECRET_HINT_FRAGMENTS = [
        "password", "passwd", "passcode", "passphrase", "pincode", "secret", "token", "onetime",
        "cardnum", "creditcard", "debitcard", "apikey", "privatekey", "accesskey", "socialsecurity", "routingnumber",
    ];
    // A hint is read from its start only. A label or placeholder can be as long
    // as the page likes, and what names a field is not found deep inside one.
    const MAX_HINT_CHARS = 256;
    // Types that carry a label or a fixed value rather than something typed.
    const NON_SECRET_TYPES = new Set(["button", "submit", "reset", "image", "checkbox", "radio", "file", "range", "color"]);

    /** @param {unknown} hint */
    function hintLooksSecret(hint) {
        const words = String(hint).slice(0, MAX_HINT_CHARS)
            .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
            .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter(Boolean);
        const joined = words.join("");
        return words.some((word) => SECRET_HINT_WORDS.has(word))
            || SECRET_HINT_FRAGMENTS.some((fragment) => joined.includes(fragment));
    }

    /** @param {{ tag: string, type: unknown, autocomplete: unknown, hints: unknown[] }} field */
    function isSensitiveField({ tag, type, autocomplete, hints }) {
        if (tag !== "input" && tag !== "textarea") return false;
        const kind = String(type || "").toLowerCase();
        if (kind === "password") return true;
        if (String(autocomplete || "").toLowerCase().split(/\s+/).some((token) => SENSITIVE_AUTOCOMPLETE.has(token))) {
            return true;
        }
        if (tag === "input" && NON_SECRET_TYPES.has(kind)) return false;
        return hints.some((hint) => hint && hintLooksSecret(hint));
    }
    // END sensitive-field-rule

    // Unlike the snapshot there is no remembering that a field was once a
    // password: a trace is a short window and, whatever the field's type is by
    // then, its `value` and `checked` are never recorded below.
    /** @param {PageNode} node */
    function isSensitiveElement(node) {
        const attr = (/** @type {string} */ name) => (typeof node.getAttribute === "function" ? node.getAttribute(name) : null);
        return isSensitiveField({
            tag: node.tagName ? node.tagName.toLowerCase() : "",
            type: attr("type"),
            autocomplete: attr("autocomplete"),
            hints: [
                attr("name"), node.id, attr("aria-label"), attr("inputmode"), attr("autocomplete"),
                attr("placeholder"), attr("title"),
                ...Array.from(node.labels || [], (label) => label.textContent),
            ],
        });
    }

    // Long enough for a class list or an inline style, short enough that one
    // mutation cannot carry a page's worth of data into the trace.
    const MAX_ATTRIBUTE_VALUE = 512;
    const ALWAYS_OMITTED_ATTRIBUTES = new Set(["value", "checked"]);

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

    /**
     * @param {string | null} value
     * @param {{ truncated?: boolean }} detail
     */
    function boundedValue(value, detail) {
        if (typeof value !== "string" || value.length <= MAX_ATTRIBUTE_VALUE) return value;
        detail.truncated = true;
        return clipText(value, MAX_ATTRIBUTE_VALUE);
    }

    // A meta tag or data attribute named like a secret (`csrf-token`), as
    // read_page withholds them.
    /**
     * @param {PageNode} node
     * @param {string} name
     */
    function isSecretAttribute(node, name) {
        if (name.startsWith("data-")) return hintLooksSecret(name.slice(5));
        if (name !== "content" || !node.tagName || node.tagName.toLowerCase() !== "meta") return false;
        const attr = (/** @type {string} */ key) => (typeof node.getAttribute === "function" ? node.getAttribute(key) : null);
        return hintLooksSecret(attr("name") || attr("property") || "");
    }

    /** @param {MutationRecord} mutation */
    function attributeValues(mutation) {
        /** @type {{ valueOmitted?: boolean, oldValue?: string | null, value?: string | null, truncated?: boolean }} */
        const detail = {};
        const name = String(mutation.attributeName).toLowerCase();
        // Said rather than silently absent, so a trace reader can tell "the
        // value was withheld" from "nothing changed".
        if (ALWAYS_OMITTED_ATTRIBUTES.has(name) || isSensitiveElement(mutation.target) || isSecretAttribute(mutation.target, name)) {
            detail.valueOmitted = true;
            return detail;
        }
        if (mutation.oldValue !== null) detail.oldValue = boundedValue(mutation.oldValue, detail);
        detail.value = boundedValue(/** @type {Element} */ (mutation.target).getAttribute(/** @type {string} */ (mutation.attributeName)), detail);
        return detail;
    }

    /**
     * @param {Trace} trace
     * @param {string} type
     * @param {object} [detail]
     * @param {number} [at]
     */
    function pushEvent(trace, type, detail = {}, at = now()) {
        if (trace.eventTypes && !trace.eventTypes.has(type)) return;
        if (trace.events.length >= MAX_EVENTS) {
            if (!trace.truncated) {
                trace.truncated = true;
                trace.events.push({
                    type: "trace.truncated",
                    at,
                    offset: at - trace.startTime,
                    limit: MAX_EVENTS,
                });
            }
            return;
        }

        trace.events.push({
            type,
            at,
            offset: at - trace.startTime,
            ...detail,
        });
    }

    /**
     * @param {string} type
     * @param {object} [detail]
     * @param {number} [at]
     */
    function recordTraceEvent(type, detail = {}, at = now()) {
        if (traces.size === 0) return;
        for (const trace of traces.values()) {
            pushEvent(trace, type, detail, at);
        }
    }

    /**
     * Whether any running trace would keep an event of this type.
     * @param {string} type
     */
    function wantsEvent(type) {
        for (const trace of traces.values()) {
            if (!trace.truncated && (!trace.eventTypes || trace.eventTypes.has(type))) return true;
        }
        return false;
    }

    function endExpiredTraces() {
        const at = now();
        for (const [id, trace] of traces) {
            if (at - trace.startTime >= MAX_TRACE_MS) traces.delete(id);
        }
    }

    window.__mcpRecordTraceEvent = recordTraceEvent;

    /**
     * @param {string} type
     * @param {string} from
     * @param {string} to
     * @param {object} [detail]
     */
    function recordUrlChange(type, from, to, detail = {}) {
        if (!from || !to || from === to) return;
        const at = now();
        recordTraceEvent("url", { from, to, reason: type }, at);
        recordTraceEvent(type, { from, to, url: to, ...detail }, at);
        lastUrl = to;
    }

    function ensureUrlMonitor() {
        if (urlTimer !== null) return;
        urlTimer = setInterval(() => {
            endExpiredTraces();
            if (traces.size === 0) {
                cleanupIfIdle();
                return;
            }
            const currentUrl = location.href;
            recordUrlChange("url.poll", lastUrl, currentUrl);
        }, URL_POLL_MS);
    }

    function ensureDomObserver() {
        if (domObserver || !document.documentElement) return;
        domObserver = new MutationObserver((mutations) => {
            // Describing a mutation is most of what this costs the page, and a
            // trace that is full or wants no DOM events would only discard it.
            if (!wantsEvent("dom.mutation")) return;
            for (const mutation of mutations) {
                /** @type {{ mutationType: MutationRecordType, selector: string | null, attribute?: string | null, added?: number, removed?: number }} */
                const detail = {
                    mutationType: mutation.type,
                    selector: selectorFor(mutation.target),
                };

                if (mutation.type === "attributes") {
                    detail.attribute = mutation.attributeName;
                    Object.assign(detail, attributeValues(mutation));
                } else if (mutation.type === "childList") {
                    detail.added = mutation.addedNodes.length;
                    detail.removed = mutation.removedNodes.length;
                }

                recordTraceEvent("dom.mutation", detail);
            }
        });

        domObserver.observe(document.documentElement, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeOldValue: true,
        });
    }

    function cleanupIfIdle() {
        if (traces.size > 0) return;
        if (urlTimer !== null) {
            clearInterval(urlTimer);
            urlTimer = null;
        }
        if (domObserver) {
            domObserver.disconnect();
            domObserver = null;
        }
    }

    const originalPushState = history.pushState;
    const originalReplaceState = history.replaceState;

    history.pushState = function (...args) {
        const from = location.href;
        const result = originalPushState.apply(this, args);
        recordUrlChange("history.pushState", from, location.href);
        return result;
    };

    history.replaceState = function (...args) {
        const from = location.href;
        const result = originalReplaceState.apply(this, args);
        recordUrlChange("history.replaceState", from, location.href);
        return result;
    };

    window.addEventListener("popstate", () => {
        recordUrlChange("popstate", lastUrl, location.href);
    });

    window.addEventListener("hashchange", (event) => {
        recordUrlChange("hashchange", event.oldURL || lastUrl, event.newURL || location.href);
    });

    window.__mcpStartTrace = (/** @type {TraceRequest} */ params = {}) => {
        const startTime = now();
        const id = params.id || `trace-${startTime}-${++traceCounter}`;
        /** @type {Trace} */
        const trace = {
            id,
            startTime,
            startUrl: location.href,
            events: [],
            eventTypes: Array.isArray(params.eventTypes) ? new Set(params.eventTypes) : null,
            truncated: false,
        };

        traces.set(id, trace);
        lastUrl = location.href;
        ensureUrlMonitor();
        ensureDomObserver();
        pushEvent(trace, "trace.start", { url: trace.startUrl }, startTime);

        return { id, startTime, url: trace.startUrl };
    };

    window.__mcpStopTrace = (/** @type {TraceRequest} */ params = {}) => {
        const id = params.id;
        const trace = traces.get(id);
        if (!trace) {
            return {
                id,
                startTime: null,
                endTime: now(),
                durationMs: 0,
                startUrl: null,
                endUrl: location.href,
                truncated: false,
                events: [],
                error: "Trace not found. The page may have navigated or reloaded, or the trace "
                    + "ran past its 10-minute limit.",
            };
        }

        const endTime = now();
        pushEvent(trace, "trace.stop", { url: location.href }, endTime);
        traces.delete(id);
        cleanupIfIdle();

        return {
            id: trace.id,
            startTime: trace.startTime,
            endTime,
            durationMs: endTime - trace.startTime,
            startUrl: trace.startUrl,
            endUrl: location.href,
            truncated: trace.truncated,
            events: trace.events,
        };
    };

    window.addEventListener("message", (event) => {
        const message = event.data;
        if (event.source !== window || message?.source !== "tabdeputyContent") return;
        if (message.type !== "start_trace" && message.type !== "stop_trace") return;

        try {
            const data = message.type === "start_trace"
                ? /** @type {NonNullable<Window["__mcpStartTrace"]>} */ (window.__mcpStartTrace)(message.params || {})
                : /** @type {NonNullable<Window["__mcpStopTrace"]>} */ (window.__mcpStopTrace)(message.params || {});

            window.postMessage({
                source: "tabdeputyPage",
                id: message.id,
                data,
            }, "*");
        } catch (err) {
            window.postMessage({
                source: "tabdeputyPage",
                id: message.id,
                error: String(/** @type {Error} */ (err).message || err),
            }, "*");
        }
    });
})();
