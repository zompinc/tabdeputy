import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mjs";

const source = contentScriptSource();

// A DOM just big enough for `read_page` with `format: "html"`: elements with
// attributes, text, a deep clone and `outerHTML` as a browser serializes it
// (attributes in double quotes, `&` and `"` escaped).
class FakeText {
    constructor(text) {
        this.nodeType = 3;
        this.textContent = text;
    }
    cloneNode() {
        return new FakeText(this.textContent);
    }
    get outerHTML() {
        return this.textContent.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }
}

class FakeElement {
    constructor(tag, attributes = {}, children = [], props = {}) {
        this.nodeType = 1;
        this.tagName = tag.toUpperCase();
        this.attributes = { ...attributes };
        this.childNodes = children;
        this.shadowRoot = null;
        this.labels = [];
        this.hidden = false;
        Object.assign(this, props);
    }
    get id() {
        return this.attributes.id ?? "";
    }
    get type() {
        return this.attributes.type ?? (this.tagName === "INPUT" ? "text" : undefined);
    }
    get children() {
        return this.childNodes.filter((c) => c.nodeType === 1);
    }
    getAttribute(name) {
        return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
    }
    hasAttribute(name) {
        return Object.hasOwn(this.attributes, name);
    }
    setAttribute(name, value) {
        this.attributes[name] = String(value);
    }
    removeAttribute(name) {
        delete this.attributes[name];
    }
    get textContent() {
        return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(text) {
        this.childNodes = text ? [new FakeText(text)] : [];
    }
    querySelectorAll(selector) {
        const tags = selector.split(",").map((s) => s.trim().toLowerCase());
        const found = [];
        const walk = (node) => {
            for (const child of node.children) {
                if (tags.includes("*") || tags.includes(child.tagName.toLowerCase())) found.push(child);
                walk(child);
            }
        };
        walk(this);
        return found;
    }
    querySelector(selector) {
        return this.querySelectorAll(selector)[0] ?? null;
    }
    cloneNode() {
        const copy = new FakeElement(this.tagName, this.attributes, this.childNodes.map((c) => c.cloneNode(true)));
        return copy;
    }
    get outerHTML() {
        const tag = this.tagName.toLowerCase();
        const attributes = Object.entries(this.attributes)
            .map(([name, value]) => ` ${name}="${String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`)
            .join("");
        return `<${tag}${attributes}>${this.childNodes.map((c) => c.outerHTML).join("")}</${tag}>`;
    }
}

const h = (tag, attributes = {}, ...children) =>
    new FakeElement(tag, attributes, children.map((c) => (typeof c === "string" ? new FakeText(c) : c)));

async function readHtml(html) {
    let listener;
    const document = {
        documentElement: html,
        body: html.querySelector("body"),
        activeElement: null,
        getElementById: () => null,
        querySelectorAll: (selector) => html.querySelectorAll(selector),
        querySelector: (selector) => html.querySelector(selector),
    };
    vm.runInNewContext(source, {
        browser: { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } },
        document,
        Event: class {},
        KeyboardEvent: class {},
        MouseEvent: class {},
        PointerEvent: class {},
        HTMLInputElement: class {},
        HTMLTextAreaElement: class {},
        MutationObserver: class { observe() {} disconnect() {} },
        Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
        NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
        WeakRef,
        setTimeout,
        clearTimeout,
        window: { addEventListener() {}, removeEventListener() {}, postMessage() {}, innerWidth: 1200, innerHeight: 800 },
    });
    const { data, error } = await new Promise((resolve) =>
        listener({ action: "read_page", params: { format: "html" } }, {}, resolve));
    assert.equal(error, null);
    return { data, page: html.outerHTML };
}

test("a secret field's value attribute is left out, as React writes one", async () => {
    const html = h("html", {}, h("body", {},
        h("input", { type: "password", name: "pw", value: "hunter2" }),
        h("input", { name: "card", autocomplete: "cc-number", value: "4111111111111111" }),
        h("textarea", { name: "recovery-token" }, "abc-def"),
        h("input", { name: "q", value: "shoes" }),
    ));
    const { data, page } = await readHtml(html);
    assert.doesNotMatch(data, /hunter2|4111111111111111|abc-def/);
    assert.match(data, /<input type="password" name="pw">/);
    assert.match(data, /value="shoes"/, "an ordinary field keeps its value");
    assert.match(page, /hunter2/, "the page itself is left alone");
});

test("hidden CSRF fields and token meta tags are withheld", async () => {
    const html = h("html", {},
        h("head", {}, h("meta", { name: "csrf-token", content: "Zx9secret" }), h("meta", { name: "viewport", content: "width=device-width" })),
        h("body", {},
            h("input", { type: "hidden", name: "_csrf", value: "Qy7secret" }),
            h("input", { type: "hidden", name: "authenticity_token", value: "Wv3secret" })),
    );
    const { data } = await readHtml(html);
    assert.doesNotMatch(data, /Zx9secret|Qy7secret|Wv3secret/);
    assert.match(data, /content="width=device-width"/);
});

test("inline scripts' text is withheld, scripts by URL and structured data stay", async () => {
    const html = h("html", {}, h("body", {},
        h("script", { id: "__NEXT_DATA__", type: "application/json" }, '{"accessToken":"eyJsecret"}'),
        h("script", {}, "window.__STATE__ = {token: 'eyJsecret2'}"),
        h("script", { src: "/app.js" }),
        h("script", { type: "application/ld+json" }, '{"@type":"Product","name":"Shoe"}'),
    ));
    const { data } = await readHtml(html);
    assert.doesNotMatch(data, /eyJsecret/);
    assert.match(data, /src="\/app.js"/);
    assert.match(data, /"@type":"Product"/);
});

// A selector that tests an attribute's value finds a field only if its value
// starts with what was guessed, which reads a withheld value a character at a
// time. Selectors that name a field by what it is still work.
async function find(selector) {
    let listener;
    const html = h("html", {}, h("body", {}, h("input", { type: "password", name: "pw", value: "hunter2" })));
    vm.runInNewContext(source, {
        browser: { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } },
        document: { documentElement: html, body: html.querySelector("body"), activeElement: null, getElementById: () => null, querySelectorAll: (s) => html.querySelectorAll(s), querySelector: (s) => html.querySelector(s) },
        Event: class {}, KeyboardEvent: class {}, MouseEvent: class {}, PointerEvent: class {},
        HTMLInputElement: class {}, HTMLTextAreaElement: class {},
        MutationObserver: class { observe() {} disconnect() {} },
        Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
        WeakRef, setTimeout, clearTimeout,
        window: { addEventListener() {}, removeEventListener() {}, postMessage() {}, innerWidth: 1200, innerHeight: 800, getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) },
    });
    return new Promise((resolve) => listener({ action: "find", params: { selector } }, {}, resolve));
}

for (const selector of [
    'input[value^="h"]',
    "input[value*=unt]",
    'a[href*="token=x"]',
    'meta[name=csrf-token][content^="Z"]',
    "[data-token^=a]",
    "input[V\\61LUE^=h]",
    "input[*|value$=2]",
    ":is([src^=x])",
]) {
    test(`a selector that tests a secret attribute's value is refused: ${selector}`, async () => {
        const { error } = await find(selector);
        assert.match(String(error), /attribute/);
    });
}

for (const selector of ["input[type=password]", '[name="pw"]', "[data-testid=submit]", "[aria-label^=Pass]", "input[value]"]) {
    test(`a selector that names a field by what it is still works: ${selector}`, async () => {
        const { error } = await find(selector);
        assert.equal(error ?? null, null);
    });
}
