/**
 * Reading the page: text extraction, shadow-DOM traversal, and the
 * accessibility snapshot with its roles, names and redaction.
 */

(() => {
    const mcp = window.__tabdeputy;
    if (!mcp || mcp.loaded.has("snapshot")) return;
    mcp.loaded.add("snapshot");
    const { clipText, escapeCssString, getUid } = mcp;

    // --- Page Reading ------------------------------------------------

    // A big application page runs to hundreds of kilobytes, which either
    // overruns the client's output limit or spends the model's context on one
    // call. Cut it and say so, rather than returning a clipped page that reads
    // like the whole thing.
    const MAX_PAGE_CHARS = 100000;
    // What a caller may ask for. The server brings `maxChars` down to this
    // before it sends, so it only matters to a caller that did not go through
    // the server: the limit has to hold here too.
    const MAX_REQUESTED_PAGE_CHARS = 1000000;

    /**
     * @typedef {{ format?: string, maxChars?: number, maxNodes?: number, charsLeft?: number }} PageParams
     * @typedef {{ remaining: number, chars: number, cut: boolean }} SnapshotBudget
     * @typedef {{
     *   uid: string, tag: string, role: string | null, value?: string, checked?: boolean,
     *   disabled?: boolean, selected?: boolean, expanded?: boolean, href?: string, frameSrc?: string,
     *   frameId?: number, childrenTruncated?: boolean, shadowClosed?: boolean, text?: string,
     *   name?: string, children?: SnapshotNode[], truncated?: boolean,
     *   budgetLeft?: { nodes: number, chars: number },
     * }} SnapshotNode
     * @typedef {{ element: PageElement, parent: RenderedEntry | null, order: number, text: string }} RenderedEntry
     */
    // An element of any kind, with what particular kinds have that is read
    // below wherever an element has it.
    /**
     * @typedef {Element & {
     *   value?: unknown, checked?: unknown, disabled?: unknown, selected?: unknown, hidden?: unknown,
     *   href?: unknown, src?: string, alt?: unknown, title?: unknown, placeholder?: unknown,
     *   type?: string, innerText?: string, form?: HTMLFormElement | null,
     *   labels?: NodeListOf<HTMLLabelElement> | null,
     *   assignedNodes?: HTMLSlotElement["assignedNodes"],
     *   assignedElements?: HTMLSlotElement["assignedElements"],
     * }} PageElement
     */

    /**
     * @param {string} value
     * @param {number} limit
     */
    function clampText(value, limit) {
        const max = limit > 0 ? Math.min(limit, MAX_REQUESTED_PAGE_CHARS) : MAX_PAGE_CHARS;
        if (value.length <= max) return value;
        const kept = clipText(value, max);
        return `${kept}\n\n[truncated: ${value.length} characters total, `
            + `${kept.length} returned. Raise maxChars, or use find or snapshot to target a region.]`;
    }

    /** @param {PageParams} params */
    function readPage(params) {
        const format = params.format || "text";
        const maxChars = Number(params.maxChars) > 0 ? Number(params.maxChars) : 0;
        switch (format) {
            case "html":
                return clampText(pageHtml(), maxChars);
            case "text":
                return clampText(pageText(), maxChars);
            case "snapshot":
                return takeSnapshot(params);
            default:
                throw new Error(`Unknown format: ${format}. Use 'text', 'html', or 'snapshot'.`);
        }
    }

    // The page's markup, from a copy with what a snapshot withholds taken out,
    // before it is cut to length (a cut inside an attribute would otherwise
    // leave part of a secret unredacted):
    // - a secret field's value (React writes what is typed into the `value`
    //   attribute), and any other attribute that mirrors it (`ng-reflect-model`);
    // - an OAuth code posted back in a form, beside its `state`;
    // - a meta tag or data attribute named like a secret (`csrf-token`);
    // - the text of inline scripts, where pages keep their state and its
    //   tokens (structured data, `application/ld+json`, is public and stays);
    // - secrets in URLs, in any attribute, as everywhere else.
    // The copy is made in an inert document, so its images don't load and the
    // page's custom elements don't run on it.
    const WITHHELD_SCRIPT = "/* withheld by tabdeputy */";
    // Attributes whose whole value is a URL, relative ones included.
    const URL_ATTRIBUTES = new Set([
        "href", "src", "action", "formaction", "poster", "data", "cite", "background", "xlink:href",
        "longdesc", "manifest", "codebase", "itemid",
    ]);

    function pageHtml() {
        const page = document.documentElement;
        const copy = /** @type {HTMLElement} */ (document.implementation.createHTMLDocument("").importNode(page, true));
        const fields = "input, textarea";
        const copies = copy.querySelectorAll(fields);
        page.querySelectorAll(fields).forEach((original, i) => {
            const twin = copies[i];
            if (twin && (isSensitiveInput(original) || isHiddenField(original) || isPostedOauthCode(original))) {
                withholdField(twin, /** @type {HTMLInputElement} */ (original).value);
            }
        });
        redactCopy(copy);
        return copy.outerHTML;
    }

    /**
     * @param {Element} twin
     * @param {string} live
     */
    function withholdField(twin, live) {
        if (typeof live === "string" && live.length >= 3) {
            for (const name of twin.getAttributeNames()) {
                if (String(twin.getAttribute(name)).includes(live)) twin.setAttribute(name, REDACTED);
            }
        }
        twin.removeAttribute("value");
        if (twin.tagName.toLowerCase() === "textarea") twin.textContent = "";
    }

    // Hidden fields carry what a form sends back without showing it: CSRF
    // tokens under every framework's own name (`_wpnonce`, `form_key`), SAML
    // assertions, OAuth codes. An agent has no use for their values.
    /** @param {Element} field */
    function isHiddenField(field) {
        return field.tagName.toLowerCase() === "input" && String(field.getAttribute("type") || "").toLowerCase() === "hidden";
    }

    // An attribute named like a secret (`csrf-token`, `data-session-id`), on
    // any element, as a URL parameter named so would be.
    /** @param {string} name */
    function attributeNameLooksSecret(name) {
        const bare = name.replace(/^data-/, "");
        return hintLooksSecret(bare) || isSecretUrlName(urlNameWords(bare)) || /nonce|formkey/.test(bare.replace(/[^a-z]/g, ""));
    }
    // Attributes that hold script or a page's state rather than markup:
    // event handlers, a frame's whole document, and the state attributes of
    // htmx, Inertia and Livewire, where CSRF headers and props live.
    const STATE_ATTRIBUTES = new Set(["srcdoc", "hx-headers", "hx-vals", "data-page", "wire:snapshot", "wire:initial-data", "x-data"]);
    const WITHHELD_TEXT = "[withheld by tabdeputy]";

    // A form_post response carries the code in a hidden field, beside `state`,
    // as a callback URL does in its query.
    /** @param {PageElement} field */
    function isPostedOauthCode(field) {
        if (String(field.getAttribute("name") || "").toLowerCase() !== "code") return false;
        const elements = field.form && field.form.elements;
        return Boolean(elements && typeof elements.namedItem === "function" && elements.namedItem("state"));
    }

    /** @param {Element | DocumentFragment} root */
    function redactCopy(root) {
        const elements = [...root.querySelectorAll("*")];
        if (root.nodeType === 1) elements.unshift(/** @type {Element} */ (root));
        for (const element of elements) {
            const tag = element.tagName.toLowerCase();
            if (tag === "script") {
                if (String(element.getAttribute("type") || "").toLowerCase() !== "application/ld+json" && element.textContent) {
                    element.textContent = WITHHELD_SCRIPT;
                }
            } else if (tag === "noscript") {
                // Read as text while scripts run, and the same markup as the
                // page's own: hidden fields and all.
                if (element.textContent) element.textContent = WITHHELD_TEXT;
            } else if (tag === "input" && isHiddenField(element)) {
                element.removeAttribute("value");
            } else if (tag === "meta") {
                const name = element.getAttribute("name") || element.getAttribute("property") || "";
                if (element.hasAttribute("content") && hintLooksSecret(name)) element.setAttribute("content", REDACTED);
            } else if (tag === "template") {
                // Not reached by querySelectorAll, but serialized with the rest.
                const content = /** @type {HTMLTemplateElement} */ (element).content;
                if (content) {
                    content.querySelectorAll("input, textarea").forEach((field) => {
                        if (isSensitiveInput(field)) withholdField(field, "");
                    });
                    redactCopy(content);
                }
            }
            for (const name of element.getAttributeNames()) {
                const value = element.getAttribute(name);
                if (value === null) continue;
                const lower = name.toLowerCase();
                const withheld = attributeNameLooksSecret(lower) || STATE_ATTRIBUTES.has(lower) || /^on/.test(lower);
                const redacted = withheld ? REDACTED : redactAttribute(name, value);
                if (redacted !== value) element.setAttribute(name, redacted);
            }
        }
    }

    /**
     * @param {string} name
     * @param {string} value
     */
    function redactAttribute(name, value) {
        const lower = name.toLowerCase();
        let out = value;
        if (lower === "srcset" || lower === "imagesrcset") {
            out = value.split(",").map((part) => part.replace(/^(\s*)(\S+)/, (/** @type {string} */ _, /** @type {string} */ lead, /** @type {string} */ url) => lead + redactUrlSecrets(url))).join(",");
        } else if (URL_ATTRIBUTES.has(lower)) {
            out = redactUrlSecrets(value);
        }
        return redactUrlsInText(out);
    }

    // The page's text, laid out as the page shows it. `innerText` does that, but
    // WebKit leaves out everything inside an open shadow root, so a page built
    // on web components read as if its components were empty. On a page that
    // has one, the text is put together from the flattened tree instead: shadow
    // hosts, slots and the elements holding a host are walked, and every other
    // element is read with its own `innerText`, as the whole page was before.
    function pageText() {
        const body = document.body;
        if (!body) return "";
        const holders = shadowHolders();
        if (holders.size === 0) return body.innerText;
        return layoutText(body, holders).replace(/[ \t]*\n[ \t]*/g, "\n").trim();
    }

    // Every open shadow host, and every element that holds one, across shadow
    // boundaries: a shadow root's top-level elements have no parent element,
    // and their way up is the root's host.
    function shadowHolders() {
        /** @type {Set<Element>} */
        const holders = new Set();
        for (const root of allRoots()) {
            if (root === document) continue;
            let node = /** @type {ShadowRoot} */ (root).host;
            while (node && !holders.has(node)) {
                holders.add(node);
                node = node.parentElement || /** @type {ShadowRoot} */ (node.parentNode)?.host || null;
            }
        }
        return holders;
    }

    // A slot's `innerText` is its fallback content rather than what is assigned
    // to it, and an element with `display: contents` has no box for `innerText`
    // to lay out, so it reads back hidden text too. Both are walked as well.
    /**
     * @param {PageElement} element
     * @param {Set<Element>} holders
     * @returns {string}
     */
    function layoutText(element, holders) {
        const readable = !holders.has(element)
            && typeof element.assignedNodes !== "function"
            && window.getComputedStyle(element).display !== "contents";
        if (readable) return element.innerText || "";

        const ownTextShows = visibilityOf(element) === "visible";
        let text = "";
        const endLine = () => { if (text && !text.endsWith("\n")) text += "\n"; };
        for (const child of renderedChildNodes(element)) {
            if (child.nodeType === Node.TEXT_NODE) {
                if (ownTextShows) text += /** @type {string} */ (child.textContent).replace(/\s+/g, " ");
                continue;
            }
            if (visibilityOf(child) === "pruned" || NEVER_RENDERED_TAGS.has(/** @type {Element} */ (child).tagName.toLowerCase())) continue;
            const part = layoutText(/** @type {Element} */ (child), holders);
            if (!startsNewRun(/** @type {Element} */ (child))) {
                text += part;
                continue;
            }
            endLine();
            text += part;
            endLine();
        }
        return text;
    }

    // No tool sends this action today, so the server's clamp does not stand in
    // front of it. It reads the page as `read_page` text does, with the same
    // default, ceiling and truncation notice.
    /** @param {{ maxChars?: number }} [params] */
    function getPageText(params = {}) {
        return readPage({ format: "text", maxChars: params.maxChars });
    }

    // --- Shadow DOM Traversal ----------------------------------------

    // querySelector and TreeWalker each see a single tree, so anything inside
    // a shadow root is invisible to them and a page built on web components
    // returns results that look complete and are not. Every lookup below
    // repeats itself against each open root instead. Closed roots stay
    // unreachable: the page chose that, and no API reaches in.
    /**
     * @param {Document | ShadowRoot} [root]
     * @returns {Generator<Document | ShadowRoot>}
     */
    function* allRoots(root = document) {
        yield root;
        for (const element of root.querySelectorAll("*")) {
            if (element.shadowRoot) yield* allRoots(element.shadowRoot);
        }
    }

    // Attributes whose values can be secrets: a field's value, URLs, a meta
    // tag's content. A selector that tests one (`input[value^="a"]`) matches
    // only if the guess is right, which reads a withheld value a character at a
    // time, so it is refused. Naming an attribute without testing its value
    // (`input[value]`) stays allowed.
    const SECRET_VALUE_ATTRIBUTES = new Set([
        "value", "href", "src", "srcset", "action", "formaction", "content", "poster", "data", "cite",
        "ping", "background", "xlink:href",
    ]);
    // Any attribute can hold a URL with a secret in it (`data-href`, a style's
    // `url(...)`), which read_page withholds. Testing part of a value
    // (`^=`, `$=`, `*=`) is allowed only on these, which name and label
    // things; testing a whole value (`=`) can't be done a character at a time.
    const PARTLY_TESTABLE = /^(?:id|class|name|type|role|for|lang|dir|title|alt|placeholder|rel|target|method|autocomplete|inputmode|slot|part|itemprop|itemtype|tabindex|aria-.*|data-(?:testid|test-id|test|cy|qa|state|component))$/;
    const PARTIAL_TESTS = new Set(["^=", "$=", "*="]);

    /** @param {string} text */
    function unescapeCss(text) {
        return text
            .replace(/\\([0-9a-f]{1,6})\s?/gi, (/** @type {string} */ _, /** @type {string} */ hex) => String.fromCodePoint(parseInt(hex, 16)))
            .replace(/\\(.)/g, "$1");
    }

    // The selector as CSS reads it: newlines normalized, comments gone (they
    // may sit anywhere, `[/**/value^=a]`) and strings emptied, so neither a
    // comment nor a `]` in a string hides an attribute test.
    /** @param {string} selector */
    function cssWithoutCommentsOrStrings(selector) {
        const text = String(selector).replace(/\r\n?|\f/g, "\n");
        let out = "";
        for (let i = 0; i < text.length; i++) {
            const char = text[i];
            if (char === "\\") {
                out += char + (text[i + 1] ?? "");
                i++;
            } else if (char === '"' || char === "'") {
                let end = i + 1;
                while (end < text.length && text[end] !== char && text[end] !== "\n") end += text[end] === "\\" ? 2 : 1;
                out += char + char;
                i = end;
            } else if (char === "/" && text[i + 1] === "*") {
                const end = text.indexOf("*/", i + 2);
                i = end === -1 ? text.length : end + 1;
            } else {
                out += char;
            }
        }
        return out;
    }

    /** @param {string} selector */
    function refuseSecretValueTest(selector) {
        const tests = /\[([^\]]*?)([~|^$*]?=)/g;
        const css = cssWithoutCommentsOrStrings(selector);
        let match;
        while ((match = tests.exec(css)) !== null) {
            const name = /** @type {string} */ (unescapeCss(match[1]).trim().toLowerCase().split("|").pop());
            const secret = SECRET_VALUE_ATTRIBUTES.has(name)
                || (name.startsWith("data-") && hintLooksSecret(name.slice(5)))
                || (PARTIAL_TESTS.has(match[2]) && !PARTLY_TESTABLE.test(name));
            if (secret) {
                throw new Error(
                    `Selectors can't test the value of the ${name} attribute, which can hold a secret tabdeputy withholds. `
                    + "Select by tag, type, name, id, class, role or text instead.",
                );
            }
        }
    }

    /** @param {string} selector */
    function deepQueryFirst(selector) {
        refuseSecretValueTest(selector);
        for (const root of allRoots()) {
            const found = root.querySelector(selector);
            if (found) return found;
        }
        return null;
    }

    /**
     * @param {string} selector
     * @param {number} [limit]
     */
    function deepQueryAll(selector, limit = Infinity) {
        refuseSecretValueTest(selector);
        /** @type {Element[]} */
        const found = [];
        for (const root of allRoots()) {
            for (const element of root.querySelectorAll(selector)) {
                found.push(element);
                if (found.length >= limit) return found;
            }
        }
        return found;
    }

    // A shadow host renders its shadow root, and the host's own children only
    // appear where a <slot> puts them, so walking both would report slotted
    // content twice. This follows the flattened tree the user actually sees.
    /**
     * @param {PageElement} element
     * @returns {Element[]}
     */
    function renderedChildren(element) {
        if (element.shadowRoot) return Array.from(element.shadowRoot.children);
        if (typeof element.assignedElements === "function") {
            // flatten resolves nested slots and falls back to the slot's own
            // children when nothing is assigned.
            return element.assignedElements({ flatten: true });
        }
        return Array.from(element.children);
    }

    // `shadowRoot` is null both for "no shadow root" and for a closed one, so a
    // closed root can only be inferred: a custom element that occupies space
    // while reporting no content of its own is rendering something we cannot
    // see. Marking it beats reporting an empty element that looks absent.
    /** @param {Element} element */
    function hasClosedShadowRoot(element) {
        if (element.shadowRoot) return false;
        if (!element.tagName || !element.tagName.includes("-")) return false;
        if (element.children.length > 0) return false;
        if (element.textContent && element.textContent.trim()) return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }

    // --- Accessibility Snapshot --------------------------------------

    const MAX_TREE_DEPTH = 30;
    const MAX_SNAPSHOT_NODES = 2000;
    // One cap for the strings a node carries: its text, its name and its value.
    // Every string in a node comes from the page, so each has one. A single
    // `aria-label` of a megabyte, referenced by every node that names it, would
    // otherwise be copied into the tree once per node.
    const MAX_TEXT_CHARS = 500;
    // URLs get more room, since cutting one makes it useless as a link. A
    // frame's `src` is what the background matches the frame on, so a URL cut
    // here leaves that frame attached to its parent and counted as unmatched.
    const MAX_URL_CHARS = 2048;
    // The caps above hold each string, and the node limit holds the count, but
    // together they allow a tree of many megabytes: 10,000 nodes asked for with
    // five strings each. This is the ceiling for the whole tree, well above
    // anything a real page produces at the default node limit, and a snapshot
    // that reaches it stops there and says so, as it does for the node limit.
    const MAX_SNAPSHOT_CHARS = 2000000;

    // The id webNavigation lists the frame under, or null where Safari can't say.
    /** @param {Element} element */
    function frameIdOf(element) {
        try {
            const id = browser.runtime.getFrameId?.(element);
            return id !== undefined && Number.isInteger(id) && id >= 0 ? id : null;
        } catch (_) {
            return null;
        }
    }

    /**
     * @param {string} text
     * @param {number} [max]
     */
    function truncateText(text, max = MAX_TEXT_CHARS) {
        return text.length <= max ? text : `${clipText(text, max - 3)}...`;
    }

    /** @param {PageParams} [params] */
    function takeSnapshot(params = {}) {
        const root = document.body || document.documentElement;
        for (const shadowRoot of allRoots()) watchForPasswordFields(shadowRoot);
        const requested = Number(params.maxNodes);
        // A page's frames share one budget, spent in order, so the background
        // asks each frame after the first with what the ones before it left:
        // `maxNodes` for the nodes, `charsLeft` for the characters. The rest of
        // the character ceiling counts as spent already.
        const charsLeft = Number(params.charsLeft);
        const allowed = charsLeft > 0 ? Math.min(charsLeft, MAX_SNAPSHOT_CHARS) : MAX_SNAPSHOT_CHARS;
        const budget = {
            remaining: requested > 0 ? requested : MAX_SNAPSHOT_NODES,
            chars: MAX_SNAPSHOT_CHARS - allowed,
            cut: false,
        };
        // The root is judged like any other element, except that the tree has to
        // hang from something: hidden by `visibility`, as a page that stops
        // itself flashing hides its body and shows `#app`, it still has a node,
        // with none of its own text, and the children that show under it.
        // Leaving it out returned no snapshot of a page `find` and `click` could see.
        const shown = visibilityOf(root);
        const tree = shown === "pruned" ? null : buildTree(root, 0, budget, shown === "visible");
        // Marked on the root as well, so a caller reading the top of a large
        // tree can tell a cut snapshot from a complete one without scanning it.
        if (tree && budget.cut) tree.truncated = true;
        // For the background to hand on to the next frame. It takes this off
        // before the snapshot leaves the extension.
        if (tree) tree.budgetLeft = { nodes: budget.remaining, chars: MAX_SNAPSHOT_CHARS - budget.chars };
        return tree;
    }

    const budgetSpent = (/** @type {SnapshotBudget} */ budget) => budget.remaining <= 0 || budget.chars >= MAX_SNAPSHOT_CHARS;

    // Counts a string against the budget as it goes into the tree, and returns
    // it. The check is on entering a node, so the tree can run over by what one
    // node carries, which the per-string caps bound.
    /**
     * @param {SnapshotBudget} budget
     * @param {string} text
     */
    function charge(budget, text) {
        budget.chars += text.length;
        return text;
    }

    // The node for an element the caller has found visible, or for the root
    // when `ownTextShows` is false because `visibility` hides it.
    /**
     * @param {PageElement} element
     * @param {number} depth
     * @param {SnapshotBudget} budget
     * @param {boolean} [ownTextShows]
     * @returns {SnapshotNode | null}
     */
    function buildTree(element, depth, budget, ownTextShows = true) {
        if (budgetSpent(budget)) {
            budget.cut = true;
            return null;
        }
        budget.remaining -= 1;

        const role = getRole(element);
        const name = getAccessibleName(element);
        const uid = getUid(element);
        const tag = element.tagName ? element.tagName.toLowerCase() : "";

        /** @type {SnapshotNode} */
        const node = { uid, tag, role };

        // Value for inputs. Secrets report their presence, not their contents,
        // so a snapshot of a filled login or payment form is safe to hand to a model.
        if (element.value !== undefined && element.value !== "") {
            node.value = isSensitiveInput(element)
                ? REDACTED
                : charge(budget, truncateText(String(element.value)));
        }

        // States
        if (element.checked) node.checked = true;
        if (element.disabled) node.disabled = true;
        if (element.selected) node.selected = true;
        if (element.getAttribute("aria-expanded") !== null) {
            node.expanded = element.getAttribute("aria-expanded") === "true";
        }

        // Href for links
        // (An SVG anchor's `href` is an object, not a string, and is left out.)
        if (tag === "a" && element.href && typeof element.href === "string") {
            node.href = charge(budget, truncateText(element.href, MAX_URL_CHARS));
        }

        // A frame's document belongs to a different content script, so the
        // background splices it in here, by the frame's id where Safari gives
        // it and else by the resolved src, and drops these markers afterwards.
        // A frame made from markup, such as srcdoc, data:, blob: or a written
        // about:blank, is listed with no URL or its parent's, so only the id
        // finds its host.
        if (tag === "iframe" || tag === "frame") {
            node.frameSrc = charge(budget, truncateText(element.src || "", MAX_URL_CHARS));
            const frameId = frameIdOf(element);
            if (frameId !== null) node.frameId = frameId;
        }

        // Children
        /** @type {SnapshotNode[]} */
        const children = [];
        if (addChildNodes(children, element, depth, budget)) node.childrenTruncated = true;
        if (children.length === 0 && hasClosedShadowRoot(element)) node.shadowClosed = true;

        // A node reports its own direct text nodes, which for a leaf is all of
        // its text, and for mixed content such as <button><span>9</span>All
        // </button> keeps "All". That is only the element's own words: the
        // children carry the rest, and for a link, button or heading the whole
        // label in reading order is `name`. A child with no node takes its words
        // with it. Reading the whole `textContent` of a node left with no child
        // nodes claimed the words of children that were hidden, or cut at a
        // limit, as its own, so a button with a hidden "Delete account" read as
        // "CancelDelete account", and a deep button as words on the div above it.
        const rawText = ownTextShows ? ownTextContent(element) : "";
        // A textarea's text content is its default value, so a sensitive one
        // would otherwise leak here what the `value` redaction above withheld.
        let text = "";
        if (rawText && !(tag === "textarea" && isSensitiveInput(element))) {
            text = rawText.trim();
            if (text) node.text = charge(budget, truncateText(text));
        }

        // A name that only repeats the node's text adds nothing, and content
        // fallback gives one to every link, button and heading. Keep it when it
        // says something the text does not: inline markup, an aria-label, an
        // alt, a label from elsewhere. find and click read the name from the
        // page, not from the tree, so omitting it here loses no way to match.
        if (name && name !== truncateText(text.replace(/\s+/g, " "))) node.name = charge(budget, name);

        if (children.length > 0) node.children = children;

        return node;
    }

    // Appends the nodes `element`'s children contribute to `nodes`, and says
    // whether any were dropped. A child hidden only by `visibility` has no
    // node, but its own children may show, and those take its place.
    //
    // The tree stops MAX_TREE_DEPTH levels down, to spare the call stack, and a
    // cut there is marked like one at the budget, on the node and on the root,
    // so a tree with controls below the limit does not read as complete. `find`
    // reaches further.
    /**
     * @param {SnapshotNode[]} nodes
     * @param {PageElement} element
     * @param {number} depth
     * @param {SnapshotBudget} budget
     * @returns {boolean}
     */
    function addChildNodes(nodes, element, depth, budget) {
        let dropped = false;
        for (const child of renderedChildren(element)) {
            const shown = visibilityOf(child);
            if (shown === "pruned") continue;
            if (depth + 1 > MAX_TREE_DEPTH) {
                budget.cut = true;
                return true;
            }
            if (shown === "invisible") {
                if (addChildNodes(nodes, child, depth + 1, budget)) dropped = true;
                continue;
            }
            const childNode = buildTree(child, depth + 1, budget);
            if (childNode) nodes.push(childNode);
            else if (budgetSpent(budget)) dropped = true;
        }
        return dropped;
    }

    // Text of an element's direct text-node children only, in document order.
    // The children are the flattened ones: a shadow host's text is its shadow
    // root's, and a slot's is what is assigned to it, falling back to its own
    // children when nothing is. Reading a slot's own children left the button
    // in `<button><slot></slot></button>` empty however it was labelled.
    /** @param {PageElement} element */
    function ownTextContent(element) {
        let text = "";
        for (const child of renderedChildNodes(element)) {
            if (child.nodeType === Node.TEXT_NODE) text += child.textContent;
        }
        return text;
    }

    // How an element shows, which is what the snapshot, names and text
    // targeting go by. Most ways of hiding take everything inside the element
    // with them, and nothing inside can undo them: `aria-hidden`, `hidden`,
    // `display: none` and `opacity: 0`. Those prune the subtree. `visibility:
    // hidden` (or `collapse`) hides the element and its own text only: it is
    // inherited, and a child that sets `visibility: visible` shows again, so
    // each child is still judged by its own style.
    /**
     * @param {Node | null | undefined} element
     * @returns {"visible" | "invisible" | "pruned"}
     */
    function visibilityOf(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE) return "pruned";
        if (/** @type {Element} */ (element).getAttribute("aria-hidden") === "true") return "pruned";
        if (/** @type {PageElement} */ (element).hidden) return "pruned";

        const style = window.getComputedStyle(/** @type {Element} */ (element));
        if (style.display === "none") return "pruned";
        if (parseFloat(style.opacity) === 0) return "pruned";
        if (style.visibility === "hidden" || style.visibility === "collapse") return "invisible";

        return "visible";
    }

    /**
     * @param {PageElement} element
     * @returns {string | null}
     */
    function getRole(element) {
        // Explicit ARIA role
        const ariaRole = element.getAttribute("role");
        if (ariaRole) return ariaRole;

        // Implicit roles by tag
        const tag = element.tagName ? element.tagName.toLowerCase() : "";
        if (tag === "input") return getInputRole(element);

        /** @type {Record<string, string>} */
        const implicitRoles = {
            a: "link",
            button: "button",
            select: "combobox",
            textarea: "textbox",
            img: "img",
            h1: "heading",
            h2: "heading",
            h3: "heading",
            h4: "heading",
            h5: "heading",
            h6: "heading",
            nav: "navigation",
            main: "main",
            aside: "complementary",
            footer: "contentinfo",
            header: "banner",
            form: "form",
            table: "table",
            ul: "list",
            ol: "list",
            li: "listitem",
            dialog: "dialog",
            details: "group",
            summary: "button",
        };

        return implicitRoles[tag] || null;
    }

    // Fields whose contents must never reach a snapshot. The rule below is a
    // pure function of a field's attributes, and trace-interceptor.js keeps a
    // copy of it because that file runs in the page's world and cannot read
    // this one. Tests/sensitive-field-rule.test.mjs fails if the two drift
    // apart, so change both together.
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

    const REDACTED = "[redacted]";

    // A show-password toggle flips the field to type=text, after which the type
    // alone no longer says it was a password. The page's own scripts do the
    // flipping, so the only way to know is to have been watching: every field
    // seen as a password stays in this set for the life of the page.
    //
    // Limits, both on purpose. A toggle that happened inside a shadow root
    // before the first snapshot was not watched, and the name and autocomplete
    // hints are what catch that field. And the set is per content script, so a
    // re-injection starts it empty.
    /** @type {WeakSet<Node>} */
    const everPassword = new WeakSet();
    /** @type {WeakSet<Node>} */
    const watchedRoots = new WeakSet();
    const isPasswordType = (/** @type {Node & { type?: unknown }} */ element) => String(element.type || "").toLowerCase() === "password";

    const typeObserver = typeof MutationObserver === "function"
        ? new MutationObserver((records) => {
            for (const record of records) {
                const target = record.target;
                if (String(record.oldValue || "").toLowerCase() === "password" || isPasswordType(target)) {
                    everPassword.add(target);
                }
            }
        })
        : null;

    // Covers the document from the first snapshot's point of view, and each
    // open shadow root as the snapshot reaches it, since an observer on the
    // document does not see into those.
    /** @param {Document | ShadowRoot} root */
    function watchForPasswordFields(root) {
        if (!typeObserver || watchedRoots.has(root)) return;
        watchedRoots.add(root);
        typeObserver.observe(root, { subtree: true, attributes: true, attributeFilter: ["type"], attributeOldValue: true });
        for (const field of root.querySelectorAll("input")) {
            if (isPasswordType(field)) everPassword.add(field);
        }
    }

    watchForPasswordFields(document);

    /** @param {PageElement} element */
    function isSensitiveInput(element) {
        const tag = element.tagName ? element.tagName.toLowerCase() : "";
        if (tag !== "input" && tag !== "textarea") return false;
        if (everPassword.has(element)) return true;
        return isSensitiveField({
            tag,
            type: element.type,
            autocomplete: element.getAttribute("autocomplete"),
            // What the page calls the field in words as well as in markup: a
            // generic `name="field7"` is often labelled "Card number".
            hints: [
                element.getAttribute("name"),
                element.id,
                element.getAttribute("aria-label"),
                element.getAttribute("inputmode"),
                element.getAttribute("autocomplete"),
                element.getAttribute("placeholder"),
                element.getAttribute("title"),
                ...Array.from(element.labels || [], (label) => label.textContent),
            ],
        });
    }

    /** @param {PageElement} element */
    function getInputRole(element) {
        const type = (element.type || "text").toLowerCase();
        /** @type {Record<string, string>} */
        const inputRoles = {
            text: "textbox",
            email: "textbox",
            password: "textbox",
            search: "searchbox",
            tel: "textbox",
            url: "textbox",
            number: "spinbutton",
            range: "slider",
            checkbox: "checkbox",
            radio: "radio",
            button: "button",
            submit: "button",
            reset: "button",
        };
        return inputRoles[type] || "textbox";
    }

    // Capped here, at the one place a name leaves, so that no source of one
    // (an attribute, a label, a referenced element) can hand back more than a
    // node is allowed to carry.
    /** @param {PageElement} element */
    function getAccessibleName(element) {
        const name = accessibleNameFrom(element);
        return name ? truncateText(name) : name;
    }

    // Page text as a name: whitespace collapsed, so that source markup wrapping
    // a label across lines reads as one, and empty when nothing but whitespace
    // is there. A name that is only whitespace must fall through to the next
    // source rather than win with a blank, and callers test for emptiness. Only
    // the start is read: a name is cut to a few hundred characters anyway, and
    // normalizing a megabyte once for every node that refers to it adds up.
    /** @param {unknown} raw */
    function nameText(raw) {
        return raw ? clipText(String(raw), MAX_TEXT_CHARS * 4).replace(/\s+/g, " ").trim() : "";
    }

    // Joins the text of several elements in order, and stops reading once there
    // is more than a name can hold: a page can list thousands of ids, or point
    // at an element holding a megabyte.
    /** @param {Iterable<Element>} elements */
    function joinedText(elements) {
        /** @type {string[]} */
        const parts = [];
        let length = 0;
        for (const labelEl of elements) {
            const text = nameText(labelEl.textContent);
            if (!text) continue;
            parts.push(text);
            length += text.length;
            if (length > MAX_TEXT_CHARS) break;
        }
        return parts.join(" ");
    }

    // `aria-labelledby` ids resolve within the element's own tree, so a control
    // inside a shadow root finds its label there. The document is tried too, so
    // a reference that used to resolve from a shadow root still does.
    /**
     * @param {Element} element
     * @param {string[]} ids
     */
    function elementsById(element, ids) {
        const scope = /** @type {Node & { getElementById?: Document["getElementById"] }} */ (element.getRootNode ? element.getRootNode() : document);
        /** @type {Element[]} */
        const found = [];
        for (const id of ids) {
            const target = (typeof scope.getElementById === "function" && scope.getElementById(id))
                || document.getElementById(id);
            if (target) found.push(target);
        }
        return found;
    }

    /**
     * @param {PageElement} element
     * @returns {string | null}
     */
    function accessibleNameFrom(element) {
        // aria-label
        const ariaLabel = nameText(element.getAttribute("aria-label"));
        if (ariaLabel) return ariaLabel;

        // aria-labelledby takes a space-separated list of ids, joined in order.
        const labelledBy = element.getAttribute("aria-labelledby");
        if (labelledBy) {
            const ids = labelledBy.split(/\s+/).filter(Boolean);
            const labelText = joinedText(elementsById(element, ids));
            if (labelText) return labelText;
        }

        // Label elements for inputs, all of them joined in order, as a control
        // may have several. `labels` covers labelable controls directly; the
        // selector fallback must escape the id, because a raw id containing a
        // quote builds a malformed selector that throws and fails the snapshot.
        if (element.labels && element.labels.length > 0) {
            const labelText = joinedText(element.labels);
            if (labelText) return labelText;
        }
        if (element.id) {
            // `for` resolves within the element's own tree, so a control inside
            // a shadow root is labelled from that root and not from the document.
            const scope = /** @type {Document | ShadowRoot} */ (element.getRootNode ? element.getRootNode() : document);
            const label = scope.querySelector(`label[for="${escapeCssString(element.id)}"]`);
            const labelText = label ? nameText(label.textContent) : "";
            if (labelText) return labelText;
        }

        // Alt text for images
        const alt = nameText(element.alt);
        if (alt) return alt;

        // Title attribute. A role named by its content only falls back to it
        // below: title is a tooltip, so `<a title="Read the full story">Read
        // more</a>` is "Read more" and the title is what is left when the
        // content says nothing.
        const fromContent = NAME_FROM_CONTENT_ROLES.has(getRole(element));
        const title = nameText(element.title);
        if (title && !fromContent) return title;

        // Placeholder for inputs
        const placeholder = nameText(element.placeholder);
        if (placeholder) return placeholder;

        // Name from content (WAI-ARIA). Without it a link such as
        // `Human <b>Brain</b> Organoids` has no name, and the tree shows only
        // its own text nodes ("Human  Organoids") with "Brain" as a separate
        // child, so the label reads out of order or, when every word sits in a
        // child, not at all.
        if (fromContent) {
            const text = contentName(element);
            if (text) return text;
            if (title) return title;
        }

        return null;
    }

    // Roles whose name is the text they contain, per the ARIA name-from-content
    // list, limited to the ones a page uses as controls and landmarks of text.
    // Rows and cells are left out on purpose: a table row named by its whole
    // row would repeat every cell's text on every row of the tree.
    /** @type {Set<string | null>} */
    const NAME_FROM_CONTENT_ROLES = new Set([
        "link", "button", "tab", "menuitem", "menuitemcheckbox", "menuitemradio",
        "option", "treeitem", "heading", "switch", "checkbox", "radio", "tooltip",
    ]);

    // ARIA lets an embedded control contribute its value to the name around it.
    // Here it contributes nothing: the snapshot withholds the value of a
    // password or card field, and a name is the one other place it could leak.
    const NAME_SKIPPED_TAGS = new Set(["input", "textarea", "select"]);

    // Their text is code or markup the browser never shows. The default
    // stylesheet hides all four, but a page can restyle them to display, and
    // `textContent` reads their contents either way.
    const NEVER_RENDERED_TAGS = new Set(["script", "style", "noscript", "template"]);

    // Block-level children are separate runs of text, so `<div>A</div><div>B</div>`
    // reads "A B" and not "AB". Inline ones stay joined.
    /** @param {Element} element */
    function startsNewRun(element) {
        const display = window.getComputedStyle(element).display;
        return display !== "inline" && display !== "contents";
    }

    // The children a user sees under an element: its open shadow root in place
    // of its light children, and a slot's assigned nodes (text included) in
    // place of the slot's own.
    /**
     * @param {PageElement} element
     * @returns {Node[]}
     */
    function renderedChildNodes(element) {
        if (element.shadowRoot) return Array.from(element.shadowRoot.childNodes);
        if (typeof element.assignedNodes === "function") {
            return element.assignedNodes({ flatten: true });
        }
        return Array.from(element.childNodes);
    }

    // The ARIA text alternative of an element's content, in document order.
    // This walks the nodes rather than reading innerText so that it follows
    // the same rules as the rest of the snapshot: whatever `visibilityOf`
    // prunes (aria-hidden, display:none) contributes nothing, an element hidden
    // by `visibility` contributes only the children that show, and form
    // controls are skipped by tag. An icon `<svg aria-hidden>` beside a label
    // therefore does not pollute the name. It stays cheap because it stops once
    // it has more than a name can hold.
    /** @param {PageElement} element */
    function contentName(element) {
        /** @type {string[]} */
        const parts = [];
        let length = 0;
        const add = (/** @type {string} */ part) => {
            parts.push(part);
            length += part.length;
        };
        /** @type {(node: Node, depth: number) => void} */
        const walk = (node, depth) => {
            // Padding spaces collapse when the parts are joined, so allow
            // headroom before declaring the name long enough.
            if (length > MAX_TEXT_CHARS * 2 || depth > MAX_TREE_DEPTH) return;
            if (node.nodeType === Node.TEXT_NODE) {
                add(/** @type {string} */ (node.textContent));
                return;
            }
            if (node.nodeType !== Node.ELEMENT_NODE) return;
            const el = /** @type {PageElement} */ (node);
            const shown = visibilityOf(el);
            if (shown === "pruned") return;
            const tag = el.tagName.toLowerCase();
            if (NAME_SKIPPED_TAGS.has(tag) || NEVER_RENDERED_TAGS.has(tag)) return;
            if (shown === "invisible") {
                for (const child of renderedChildNodes(el)) {
                    if (child.nodeType === Node.ELEMENT_NODE) walk(child, depth + 1);
                }
                return;
            }
            // A nested element that names itself (an icon with aria-label, an
            // image with alt) is read by that name rather than by its insides.
            const label = nameText(el.getAttribute("aria-label") || el.alt);
            const separate = startsNewRun(el);
            if (separate) add(" ");
            if (label) add(label);
            else for (const child of renderedChildNodes(el)) walk(child, depth + 1);
            if (separate) add(" ");
        };
        for (const child of renderedChildNodes(element)) walk(child, 0);
        return truncateText(parts.join("").replace(/\s+/g, " ").trim());
    }

    // --- Rendered Text -----------------------------------------------

    // Past this the walk below gives up on a subtree rather than risk the call
    // stack on a pathologically deep page. Well beyond MAX_TREE_DEPTH, because
    // text targeting worked on deep pages before the snapshot's own limit
    // existed for it.
    const MAX_RENDERED_DEPTH = 500;

    // Every element the snapshot would show, with the text a user sees in it,
    // for which `test(element, text)` holds, in document order. `text` has its
    // whitespace collapsed and is lower case, so that source indentation and
    // capitals do not decide a match. Each result also names its `parent`
    // entry, which lets a caller tell which matches enclose which, across
    // shadow and slot boundaries that `parentElement` stops at.
    //
    // `textContent` is the wrong thing to match on. It includes the text of
    // hidden children, script and style, so `<button>Cancel<span hidden>Delete
    // account</span></button>` was found by "Delete account" and clicked. This
    // follows the same rules as the tree: whatever `visibilityOf` prunes goes
    // with everything under it, an element hidden by `visibility` is not
    // offered and has no text of its own but its children that show are, the
    // children are the flattened ones, and a form control contributes no text
    // of its own.
    /** @param {(element: PageElement, text: string) => unknown} test */
    function renderedElements(test) {
        return walkRendered(test).matched;
    }

    // Whether the page shows `text` anywhere, matched the way `find` and
    // `click` match it, so text an agent can target is text it can wait for.
    // `innerText`, which this used to search, leaves out open shadow roots in
    // WebKit, so a wait for a component's text ran out its whole timeout.
    /** @param {string} text */
    function pageShowsText(text) {
        return collapseText(walkRendered(() => false).text).includes(collapseText(text));
    }

    // What rendered text is compared as: whitespace collapsed, lower case.
    const collapseText = (/** @type {string} */ text) => text.replace(/\s+/g, " ").trim().toLowerCase();

    // The walk behind `renderedElements`: the entries that matched, in document
    // order, and the text of the whole page as the walk read it.
    /** @param {(element: PageElement, text: string) => unknown} test */
    function walkRendered(test) {
        const root = document.body || document.documentElement;
        /** @type {RenderedEntry[]} */
        const matched = [];
        let order = 0;
        /** @type {(element: PageElement, depth: number, parent: RenderedEntry | null) => string} */
        const walk = (element, depth, parent) => {
            if (depth > MAX_RENDERED_DEPTH) return "";
            const shown = visibilityOf(element);
            if (shown === "pruned") return "";
            const tag = element.tagName.toLowerCase();
            if (NEVER_RENDERED_TAGS.has(tag)) return "";
            if (shown === "invisible") {
                if (NAME_SKIPPED_TAGS.has(tag)) return "";
                // Its children that show are offered under the nearest
                // ancestor that does, in its place.
                let text = "";
                for (const child of renderedChildNodes(element)) {
                    if (child.nodeType !== Node.ELEMENT_NODE) continue;
                    const run = walk(/** @type {Element} */ (child), depth + 1, parent);
                    text += run && startsNewRun(/** @type {Element} */ (child)) ? ` ${run} ` : run;
                }
                return text;
            }

            const entry = /** @type {RenderedEntry} */ ({ element, parent, order: order++ });
            let text = "";
            if (!NAME_SKIPPED_TAGS.has(tag)) {
                for (const child of renderedChildNodes(element)) {
                    if (child.nodeType === Node.TEXT_NODE) {
                        text += child.textContent;
                    } else if (child.nodeType === Node.ELEMENT_NODE) {
                        const run = walk(/** @type {Element} */ (child), depth + 1, entry);
                        text += run && startsNewRun(/** @type {Element} */ (child)) ? ` ${run} ` : run;
                    }
                }
            }
            entry.text = collapseText(text);
            // The body itself is never offered: it holds everything, and so
            // matches whatever any element does.
            if (element !== root && test(element, entry.text)) matched.push(entry);
            return text;
        };
        const text = root ? walk(root, 0, null) : "";
        return { matched: matched.sort((a, b) => a.order - b.order), text };
    }

    // The text a user sees inside one element, read by the rules above, with
    // its whitespace collapsed, up to `max` characters. `find` and `click`
    // describe an element by it, so a button found by "Cancel" is not reported
    // as "CancelDelete account" from a hidden child, and a script's source is
    // not reported as page text. The element's own children are read whatever
    // it is, so a textarea gives its default text and a hidden element found
    // by selector gives what it holds. It stops once it has `max` characters,
    // and reads only the start of each text node, so describing a container
    // does not read the whole page under it.
    /**
     * @param {Element} element
     * @param {number} max
     */
    function renderedText(element, max) {
        // A script, style or noscript selected on its own (`find` by selector)
        // would otherwise give its source, where pages keep tokens.
        if (NEVER_RENDERED_TAGS.has(element.tagName.toLowerCase())) return "";
        let length = 0;
        // `ownText` is false under an element hidden by `visibility`, whose
        // own text doesn't show but whose children that show do.
        /** @type {(node: PageElement, depth: number, ownText: boolean) => string} */
        const read = (node, depth, ownText) => {
            let text = "";
            for (const child of renderedChildNodes(node)) {
                if (length > max) break;
                if (child.nodeType === Node.TEXT_NODE) {
                    if (!ownText) continue;
                    const part = clipText(/** @type {string} */ (child.textContent), max * 4).replace(/\s+/g, " ");
                    text += part;
                    length += part.length;
                } else if (child.nodeType === Node.ELEMENT_NODE) {
                    if (depth >= MAX_RENDERED_DEPTH) continue;
                    const shown = visibilityOf(child);
                    const tag = /** @type {Element} */ (child).tagName.toLowerCase();
                    if (shown === "pruned" || NEVER_RENDERED_TAGS.has(tag) || NAME_SKIPPED_TAGS.has(tag)) continue;
                    const run = read(/** @type {Element} */ (child), depth + 1, shown === "visible");
                    text += run && startsNewRun(/** @type {Element} */ (child)) ? ` ${run} ` : run;
                }
            }
            return text;
        };
        return clipText(read(element, 0, true).replace(/\s+/g, " ").trim(), max);
    }


    Object.assign(mcp, { allRoots, deepQueryAll, deepQueryFirst, getAccessibleName, getPageText, getRole, isSensitiveInput, pageShowsText, readPage, renderedElements, renderedText, takeSnapshot, truncateText });
})();
