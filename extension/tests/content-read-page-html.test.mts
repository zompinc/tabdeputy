import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mts";

const source = contentScriptSource();

// A DOM just big enough for `read_page` with `format: "html"`: elements with
// attributes, text, a deep clone and `outerHTML` as a browser serializes it
// (attributes in double quotes, `&` and `"` escaped).
type FakeNode = { nodeType: number; readonly textContent: string; readonly outerHTML: string; cloneNode(deep?: boolean): FakeNode };

type FakeForm = { elements: FakeElement[] & { namedItem: (name: string) => FakeElement | null } };

type Reply = { error: string | null; data: any };

type Listener = (message: { action: string; params: object }, sender: object, sendResponse: (reply: Reply) => void) => void;

class FakeText {
    declare nodeType: number;
    declare textContent: string;

    constructor(text: string) {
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
    declare nodeType: number;
    declare tagName: string;
    declare attributes: Record<string, string>;
    declare childNodes: FakeNode[];
    declare shadowRoot: null;
    declare labels: unknown[];
    declare hidden: boolean;
    declare cloned?: boolean;
    declare form?: FakeForm;
    declare value?: string;

    constructor(tag: string, attributes: Record<string, string> = {}, children: FakeNode[] = [], props: object = {}) {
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
        return this.childNodes.filter((c): c is FakeElement => c.nodeType === 1);
    }
    getAttribute(name: string) {
        return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
    }
    getBoundingClientRect() {
        return { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 };
    }
    getClientRects() {
        return [this.getBoundingClientRect()];
    }
    getAttributeNames() {
        return Object.keys(this.attributes);
    }
    hasAttribute(name: string) {
        return Object.hasOwn(this.attributes, name);
    }
    setAttribute(name: string, value: unknown) {
        this.attributes[name] = String(value);
    }
    removeAttribute(name: string) {
        delete this.attributes[name];
    }
    get textContent() {
        return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(text: string) {
        this.childNodes = text ? [new FakeText(text)] : [];
    }
    querySelectorAll(selector: string): FakeElement[] {
        const tags = selector.split(",").map((s) => s.trim().toLowerCase());
        const found: FakeElement[] = [];
        const walk = (node: FakeElement): void => {
            for (const child of node.children) {
                if (tags.includes("*") || tags.includes(child.tagName.toLowerCase())) found.push(child);
                walk(child);
            }
        };
        walk(this);
        return found;
    }
    querySelector(selector: string) {
        return this.querySelectorAll(selector)[0] ?? null;
    }
    cloneNode() {
        const copy = new FakeElement(this.tagName, this.attributes, this.childNodes.map((c) => c.cloneNode(true)));
        copy.cloned = true;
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

const h = (tag: string, attributes: Record<string, string> = {}, ...children: (FakeNode | string)[]) =>
    new FakeElement(tag, attributes, children.map((c) => (typeof c === "string" ? new FakeText(c) : c)));

async function readHtml(html: FakeElement, params: object = {}) {
    let listener: Listener;
    let imported = 0;
    const document = {
        implementation: {
            // An inert document: what is imported into it loads nothing.
            createHTMLDocument: () => ({ importNode: (node: FakeNode) => { imported += 1; return node.cloneNode(true); } }),
        },
        documentElement: html,
        body: html.querySelector("body"),
        activeElement: null,
        getElementById: () => null,
        querySelectorAll: (selector: string) => html.querySelectorAll(selector),
        querySelector: (selector: string) => html.querySelector(selector),
    };
    vm.runInNewContext(source, {
        browser: { runtime: { onMessage: { addListener: (fn: Listener) => { listener = fn; } } } },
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
    const { data, error } = await new Promise<Reply>((resolve) =>
        listener({ action: "read_page", params: { format: "html", ...params } }, {}, resolve));
    assert.equal(error, null);
    return { data, page: html.outerHTML, imported };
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
async function find(selector: string) {
    let listener: Listener;
    const html = h("html", {}, h("body", {}, h("input", { type: "password", name: "pw", value: "hunter2" })));
    vm.runInNewContext(source, {
        browser: { runtime: { onMessage: { addListener: (fn: Listener) => { listener = fn; } } } },
        document: { documentElement: html, body: html.querySelector("body"), activeElement: null, getElementById: () => null, querySelectorAll: (s: string) => html.querySelectorAll(s), querySelector: (s: string) => html.querySelector(s) },
        Event: class {}, KeyboardEvent: class {}, MouseEvent: class {}, PointerEvent: class {},
        HTMLInputElement: class {}, HTMLTextAreaElement: class {},
        MutationObserver: class { observe() {} disconnect() {} },
        Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
        WeakRef, setTimeout, clearTimeout,
        window: { addEventListener() {}, removeEventListener() {}, postMessage() {}, innerWidth: 1200, innerHeight: 800, getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) },
    });
    return new Promise<Reply>((resolve) => listener({ action: "find", params: { selector } }, {}, resolve));
}

for (const selector of [
    'input[value/**/^="h"]',
    "input[/**/value^=h]",
    'input[/*]*/value^="h"]',
    "[\\76\r\nalue^=h]",
    '[data-href^="https://x"]',
    '[style*="token=a"]',
    '[onclick*="token=a"]',
    "[srcdoc*=a]",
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

for (const selector of [
    "input[type=password]", '[name="pw"]', "[data-testid=submit]", "[aria-label^=Pass]", "input[value]",
    "[class*=btn]", "[id^=react-]", "[data-state=open]", '[title="a /* b */"]', '[title="]"][name=pw]',
]) {
    test(`a selector that names a field by what it is still works: ${selector}`, async () => {
        const { error } = await find(selector);
        assert.equal(error ?? null, null);
    });
}

test("the copy is made in an inert document, so nothing on it loads or runs", async () => {
    const { imported } = await readHtml(h("html", {}, h("body", {}, h("img", { src: "/pixel.gif" }))));
    assert.equal(imported, 1);
});

test("a cut inside a link never leaves part of its secret", async () => {
    const page = () => h("html", {}, h("body", {}, h("a", { href: "https://app.example/cb?access_token=SECRETVALUE123" }, "go")));
    const at = page().outerHTML.indexOf("SECRET");
    for (const cut of [at + 3, at + 9, at + 14]) {
        const { data } = await readHtml(page(), { maxChars: cut });
        assert.doesNotMatch(data, /SEC|VALUE/, `cut at ${cut}`);
    }
});

test("a quote in the page's text doesn't let a link's secret through", async () => {
    const html = h("html", {}, h("body", {},
        h("p", {}, 'set x="'),
        h("a", { href: "https://e.example/?token=SECRET1" }, "link"),
    ));
    const { data } = await readHtml(html);
    assert.doesNotMatch(data, /SECRET1/);
});

test("secrets anywhere in an attribute are withheld, not only in links", async () => {
    const html = h("html", {},
        h("head", {}, h("meta", { "http-equiv": "refresh", content: "0;url=https://app.example/go?token=SECRET2" })),
        h("body", { "data-csrf-token": "SECRET3", "data-api-key": "SECRET4" },
            h("div", { style: "background:url(https://cdn.example/a.png?sig=SECRET5)" }),
            h("div", { "data-config": '{"url":"https://app.example/x?access_token=SECRET6"}' }),
            h("a", { href: "/cb?code=SECRET7&state=xyz" }, "back"),
            h("img", { srcset: "/a.png?token=SECRET8 1x, /b.png 2x" }),
            h("a", { href: "/search?q=shoes&page=2" }, "next"),
        ),
    );
    const { data } = await readHtml(html);
    assert.doesNotMatch(data, /SECRET\d/);
    assert.match(data, /href="\/search\?q=shoes&amp;page=2"/, "a link without secrets is unchanged");
    assert.match(data, /b\.png 2x/);
});

test("an attribute that mirrors a secret field's value is withheld with it", async () => {
    const pw = new FakeElement("input", { type: "password", name: "pw", "ng-reflect-model": "hunter2x", "data-value": "hunter2x" }, [], { value: "hunter2x" });
    const { data } = await readHtml(h("html", {}, h("body", {}, pw)));
    assert.doesNotMatch(data, /hunter2x/);
});

test("an OAuth code posted back in a form is withheld", async () => {
    const state = h("input", { type: "hidden", name: "state", value: "st4te" });
    const code = h("input", { type: "hidden", name: "code", value: "SECRET9" });
    const form = h("form", { method: "post", action: "https://app.example/cb" }, code, state);
    const elements = [code, state];
    code.form = state.form = { elements: Object.assign(elements, { namedItem: (n: string) => elements.find((e) => e.getAttribute("name") === n) ?? null }) };
    const { data } = await readHtml(h("html", {}, h("body", {}, form)));
    assert.doesNotMatch(data, /SECRET9/);
});

async function findIn(html: FakeElement, selector: string) {
    let listener: Listener;
    vm.runInNewContext(source, {
        browser: { runtime: { onMessage: { addListener: (fn: Listener) => { listener = fn; } } } },
        document: { documentElement: html, body: html.querySelector("body"), activeElement: null, getElementById: () => null, querySelectorAll: (s: string) => html.querySelectorAll(s), querySelector: (s: string) => html.querySelector(s) },
        Event: class {}, KeyboardEvent: class {}, MouseEvent: class {}, PointerEvent: class {},
        HTMLInputElement: class {}, HTMLTextAreaElement: class {},
        MutationObserver: class { observe() {} disconnect() {} },
        Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
        WeakRef, setTimeout, clearTimeout,
        window: { addEventListener() {}, removeEventListener() {}, postMessage() {}, innerWidth: 1200, innerHeight: 800, getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) },
    });
    return new Promise<Reply>((resolve) => listener({ action: "find", params: { selector } }, {}, resolve));
}

test("find on a script or noscript gives no text from it", async () => {
    const html = h("html", {}, h("body", {},
        h("script", {}, 'window.Laravel = {"csrfToken":"SECRET1"};'),
        h("noscript", {}, '<input type="hidden" name="authenticity_token" value="SECRET2">'),
    ));
    for (const selector of ["script", "noscript"]) {
        const result = await findIn(html, selector);
        assert.equal(result.error, null, selector);
        assert.doesNotMatch(JSON.stringify(result), /SECRET/, selector);
    }
});

test("every hidden field's value is withheld, whatever it is called", async () => {
    const html = h("html", {}, h("body", {},
        h("input", { type: "hidden", name: "_wpnonce", value: "SECRET1" }),
        h("input", { type: "hidden", name: "form_key", value: "SECRET2" }),
        h("input", { type: "hidden", name: "SAMLResponse", value: "SECRET3" }),
    ));
    const { data } = await readHtml(html);
    assert.doesNotMatch(data, /SECRET/);
});

test("page state outside inline scripts is withheld too", async () => {
    const html = h("html", {}, h("body", { "hx-headers": '{"X-CSRFToken":"SECRET1"}' },
        h("script", { src: "/app.js" }, "var token = 'SECRET2';"),
        h("noscript", {}, '<input type="hidden" name="t" value="SECRET3">'),
        h("button", { onclick: "send('SECRET4')" }, "Send"),
        h("iframe", { srcdoc: "<p>SECRET5</p>" }),
        h("my-app", { "csrf-token": "SECRET6", "session-id": "SECRET7" }),
        h("div", { "data-page": '{"props":{"csrf":"SECRET8"}}', "hx-vals": '{"key":"SECRET9"}' }),
        h("a", { title: "Docs", href: "/docs" }, "docs"),
    ));
    const { data } = await readHtml(html);
    assert.doesNotMatch(data, /SECRET\d/);
    assert.match(data, /title="Docs"/);
    assert.match(data, /src="\/app.js"/);
});
