"use strict";

// javascript_tool in Firefox: the agent's code is compiled with `Function`.
// Chromium's build runs it through the userScripts API instead
// (background-javascript-userscripts.js), since the Chrome Web Store does not
// allow an extension to compile strings, and this file is not in that build.

// --- JavaScript execution --------------------------------------------
//
// The agent's code is compiled in the page's own world, so it sees the page's
// globals. A page whose Content Security Policy forbids evaluating strings
// refuses that compile, and then the code runs in the content scripts' isolated
// world instead, which shares the DOM.
//
// Where the code runs is decided before any of it runs, by a probe that only
// compiles, and never from how a run turned out. A run in the page's world goes
// through the page's own `Promise`, `Function` and error objects, so a page can
// make a finished run look like anything, including a refusal; deciding from
// that once ran the code a second time in the isolated world, repeating every
// click, submission or purchase it made. A page sets its own CSP, so it can
// still choose the isolated world by refusing; what it cannot do is get the
// code run twice.

/**
 * The two forms the agent's code is tried in: a bare expression, then a function body.
 *
 * Each closes on a line of its own, as `Function` closes a body it is given,
 * because code whose last line is a `//` comment otherwise comments out the
 * closing brackets and fails as a syntax error in both forms.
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
// (neither form is valid code). The sources arrive ready-made and the answer is
// a string, so there is nothing of the page's in the result.
function probeUserCode(expressionSource, statementsSource) {
    "use strict";
    const refused = (e) => typeof EvalError !== "undefined" && e instanceof EvalError;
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
function runUserCode(source) {
    "use strict";
    const failure = (e) => ({ ok: false, error: e && e.message ? String(e.message) : String(e) });
    let fn;
    try {
        fn = new Function(source);
    } catch (e) {
        return failure(e);
    }
    try {
        return fn().then((value) => ({ ok: true, value }), failure);
    } catch (e) {
        return failure(e);
    }
}

const USER_CODE_FORMS = new Set(["expression", "statements", "refused", "syntax"]);

async function runJavaScriptByEval(params) {
    const tabId = params.tabId;
    await ensureTabAccess(tabId);
    const sources = userCodeSources(params.code);
    const inWorld = async (world, func, args) => {
        const results = await browser.scripting.executeScript({ target: { tabId }, func, args, world });
        return results && results.length > 0 ? results[0].result : undefined;
    };
    const probe = async (world) => {
        const form = await inWorld(world, probeUserCode, [sources.expression, sources.statements]);
        // Anything else is a probe that did not run as written; the plain run
        // below then reports whatever the code does.
        return USER_CODE_FORMS.has(form) ? form : "statements";
    };

    let world = "MAIN";
    let form = await probe("MAIN");
    if (form === "refused") {
        // The isolated world does not inherit the page's CSP and still shares
        // the DOM, so DOM-based code survives a strict script-src. Page
        // JavaScript globals do not exist there, which the caller is told.
        world = "ISOLATED";
        form = await probe("ISOLATED");
        if (form === "refused") {
            throw new Error(
                "The page's Content Security Policy blocks evaluating code as a string, "
                + "in both the page world and the extension's isolated world. "
                + "Use snapshot, find, or read_page to inspect the page, and click or "
                + "type_text to drive it."
            );
        }
    }

    // Exactly one run, in the world the probe settled on. A form that will not
    // compile is run as a body, which reports the syntax error as it stands.
    const outcome = await inWorld(world, runUserCode, [form === "expression" ? sources.expression : sources.statements]);
    // No envelope at all is what a result that cannot be cloned out of the page
    // looks like, and has always read as a value of `undefined`.
    const result = outcome && typeof outcome.ok === "boolean" ? outcome : { ok: true, value: undefined };
    if (!result.ok) throw new Error(result.error);
    const value = result.value !== undefined ? JSON.stringify(result.value) : "undefined";
    return world === "ISOLATED"
        ? `${value}\n\n[Ran in the extension's isolated world: the page's CSP blocked evaluation in the page world. The DOM is shared, but page JavaScript globals such as window properties set by the site are not visible.]`
        : value;
}
