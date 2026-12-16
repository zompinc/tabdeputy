"use strict";

// javascript_tool in Firefox: the agent's code is compiled with `Function`.
// Chromium's build runs it through the userScripts API instead
// (background-javascript-userscripts.js), since the Chrome Web Store does not
// allow an extension to compile strings, and this file is not in that build.

// --- JavaScript execution --------------------------------------------
//
// The agent's code is compiled in the page's own world, so it sees the page's
// globals. A page whose Content Security Policy forbids evaluating strings
// refuses that compile, and then the call is refused. The code never runs in
// the content scripts' isolated world instead: that world holds tabdeputy's own
// extension APIs, `storage.local` among them, where its settings and the CLI
// PIN record live, so code there could turn on what the user left off.
//
// Whether the page refuses is decided before any of the code runs, by a probe
// that only compiles, and never from how a run turned out: a run in the page's
// world goes through the page's own `Promise`, `Function` and error objects,
// so a page can make a finished run look like anything, including a refusal.

/**
 * The two forms the agent's code is tried in: a bare expression, then a function body.
 *
 * Each closes on a line of its own, as `Function` closes a body it is given,
 * because code whose last line is a `//` comment otherwise comments out the
 * closing brackets and fails as a syntax error in both forms.
 * @param {unknown} code
 */
function userCodeSources(code) {
    const text = String(code);
    return {
        expression: `return (async () => (${text.trim().replace(/;+$/, "")}\n))()`,
        statements: `return (async () => { ${text}\n})()`,
    };
}

// Injected into a page's world, so it must not close over anything here. Compiles
// both forms and runs neither, and says which compiled: "expression",
// "statements", "refused" (this world will not compile strings), or "syntax"
// (neither form is valid code), or "pageChanged" when the page is no longer
// on `origin`, before the page's `Function` sees any of the code. The sources arrive ready-made and the answer is
// a string, so there is nothing of the page's in the result.
/** @param {string | null} origin @param {string} expressionSource @param {string} statementsSource */
function probeUserCode(origin, expressionSource, statementsSource) {
    "use strict";
    let onSite = !origin || location.origin === origin;
    if (!onSite && location.origin === "null") {
        // A sandboxed page's opaque origin: its address is compared by
        // character, because the page's own builtins (URL, RegExp, String
        // methods) can lie and operators can't.
        const href = location.href;
        const site = /** @type {string} */ (origin);
        onSite = href.length > site.length && href[site.length] === "/";
        for (let i = 0; onSite && i < site.length; i++) onSite = href[i] === site[i];
    }
    if (!onSite) return "pageChanged";
    const refused = (/** @type {unknown} */ e) => typeof EvalError !== "undefined" && e instanceof EvalError;
    try {
        new Function(expressionSource);
        return "expression";
    } catch (e) {
        if (refused(e)) return "refused";
    }
    try {
        new Function(statementsSource);
        return "statements";
    } catch (e) {
        return refused(e) ? "refused" : "syntax";
    }
}

// Injected into a page's world, so it must not close over anything here. Runs
// one form of the agent's code, once, and returns an envelope with the value or
// the error: `{ ok: true, value }` or `{ ok: false, error }`. The user's value
// only ever sits inside `value`, so nothing it holds can read as an outcome.
// Nothing runs if the page is no longer on `origin`, the site whose grant was
// checked: the tab can navigate between that check and this injection. A page
// cannot redefine `location`.
/** @typedef {{ok: boolean, pageChanged?: boolean, error?: string, value?: unknown}} UserCodeOutcome */

/**
 * @param {string | null} origin
 * @param {string} source
 * @returns {UserCodeOutcome | Promise<UserCodeOutcome>}
 */
function runUserCode(origin, source) {
    "use strict";
    let onSite = !origin || location.origin === origin;
    if (!onSite && location.origin === "null") {
        // A sandboxed page's opaque origin: its address is compared by
        // character, because the page's own builtins (URL, RegExp, String
        // methods) can lie and operators can't.
        const href = location.href;
        const site = /** @type {string} */ (origin);
        onSite = href.length > site.length && href[site.length] === "/";
        for (let i = 0; onSite && i < site.length; i++) onSite = href[i] === site[i];
    }
    if (!onSite) return { ok: false, pageChanged: true, error: "" };
    /** @param {unknown} e @returns {UserCodeOutcome} */
    const failure = (e) => {
        const error = /** @type {{message?: unknown}} */ (e);
        return { ok: false, error: error && error.message ? String(error.message) : String(error) };
    };
    let fn;
    try {
        fn = new Function(source);
    } catch (e) {
        return failure(e);
    }
    try {
        return fn().then((/** @type {unknown} */ value) => ({ ok: true, value }), failure);
    } catch (e) {
        return failure(e);
    }
}

/** @type {Set<string | undefined>} */
const USER_CODE_FORMS = new Set(["expression", "statements", "refused", "syntax", "pageChanged"]);

/** @param {{tabId: number, code?: unknown}} params */
async function runJavaScriptByEval(params) {
    const tabId = params.tabId;
    /** @type {string | null} */
    const origin = await ensureTabAccess(tabId);
    const sources = userCodeSources(params.code);
    /**
     * @template {unknown[]} A
     * @template R
     * @param {"MAIN" | "ISOLATED"} world
     * @param {(...args: A) => R} func
     * @param {A} args
     */
    const inWorld = async (world, func, args) => {
        const results = await browser.scripting.executeScript({ target: { tabId }, func, args, world });
        return results && results.length > 0 ? results[0].result : undefined;
    };
    const probe = async (/** @type {"MAIN" | "ISOLATED"} */ world) => {
        const form = await inWorld(world, probeUserCode, [origin, sources.expression, sources.statements]);
        // Anything else is a probe that did not run as written; the plain run
        // below then reports whatever the code does.
        return USER_CODE_FORMS.has(form) ? form : "statements";
    };

    const form = await probe("MAIN");
    if (form === "pageChanged") throw pageChangedError();
    if (form === "refused") {
        throw new Error(
            "The page's Content Security Policy blocks evaluating code as a string. "
            + "Use snapshot, find, or read_page to inspect the page, and click or "
            + "type_text to drive it."
        );
    }

    // Exactly one run. A form that will not compile is run as a body, which
    // reports the syntax error as it stands.
    const outcome = await inWorld("MAIN", runUserCode, [origin, form === "expression" ? sources.expression : sources.statements]);
    // No envelope at all is what a result that cannot be cloned out of the page
    // looks like, and has always read as a value of `undefined`.
    const result = outcome && typeof outcome.ok === "boolean" ? outcome : { ok: true, value: undefined };
    if (result.pageChanged) throw pageChangedError();
    if (!result.ok) throw new Error(result.error);
    return result.value !== undefined ? JSON.stringify(result.value) : "undefined";
}
