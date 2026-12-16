"use strict";

// javascript_tool in Chromium: the agent's code runs through the userScripts
// API, the one way the Chrome Web Store lets an extension run code that is not
// in its package. The browser offers the API only once the user allows it:
// Chrome and Edge 138 and later have an "Allow User Scripts" switch on the
// extension's details page, and earlier versions need developer mode. That is
// on top of tabdeputy's own switch for javascript_tool.
//
// As in background-javascript-eval.js, the code is never run twice. Which form
// it takes (a bare expression or a function body) is decided before any of it
// runs, by compiling both in a user script world of tabdeputy's own, which the
// page cannot reach. Then it runs once, in the page's world, so it sees the
// page's globals. A page's Content Security Policy does not apply to scripts
// the browser injects this way.

/** The world the compile check runs in, allowed to compile strings. */
const USER_SCRIPT_PROBE_WORLD = "tabdeputy-probe";

/** The JavaScript-off error, or null when the browser offers userScripts. */
function userScriptsUnavailableError() {
    try {
        // Throws, rather than rejecting, while the user hasn't allowed it.
        void browser.userScripts.getScripts();
        return null;
    } catch (_) {
        return new Error(
            "javascript_tool needs the browser to allow user scripts for tabdeputy: on tabdeputy's page "
            + "in the browser's extensions settings, turn on \"Allow User Scripts\" (before Chrome and "
            + "Edge 138, turn on developer mode instead). Ask the user to do this."
        );
    }
}

/**
 * The two forms the agent's code is tried in, each an expression whose value
 * is a promise: a bare expression, then a function body. Each closes on a line
 * of its own, so code whose last line is a `//` comment doesn't comment out the
 * closing brackets.
 * @param {unknown} code
 */
function userScriptForms(code) {
    const text = String(code);
    return {
        expression: `(async () => (${text.trim().replace(/;+$/, "")}\n))()`,
        statements: `(async () => { ${text}\n})()`,
    };
}

/**
 * @param {number} tabId
 * @param {string} code
 * @param {"MAIN" | "USER_SCRIPT"} world
 * @param {string} [worldId]
 */
async function runUserScript(tabId, code, world, worldId) {
    const results = await browser.userScripts.execute({
        target: { tabId },
        js: [{ code }],
        world,
        ...(worldId ? { worldId } : {}),
    });
    const first = results && results[0];
    if (first && first.error) throw new Error(first.error);
    return first ? first.result : undefined;
}

/**
 * Which form compiles, "expression" or "statements", or the compile error
 * when neither does. The forms go in as string literals and are only
 * compiled, never called.
 * @param {number} tabId
 * @param {{expression: string, statements: string}} forms
 */
async function probeUserScriptForms(tabId, forms) {
    await browser.userScripts.configureWorld({
        worldId: USER_SCRIPT_PROBE_WORLD,
        csp: "script-src 'self' 'unsafe-eval'",
    });
    const probe = `(() => {
        let error = "";
        for (const [form, source] of ${JSON.stringify(Object.entries(forms))}) {
            try { new Function("return " + source); return form; } catch (e) { error = String(e); }
        }
        return "syntax:" + error;
    })()`;
    const form = await runUserScript(tabId, probe, "USER_SCRIPT", USER_SCRIPT_PROBE_WORLD);
    if (typeof form === "string" && form.startsWith("syntax:")) {
        throw new Error(form.slice("syntax:".length) || "SyntaxError");
    }
    // Anything else is a probe that did not run as written; the code then runs
    // as a body, which reports whatever it does.
    return form === "expression" ? form : "statements";
}

/** @param {{tabId: number, code?: unknown}} params */
async function runJavaScriptByUserScripts(params) {
    const tabId = params.tabId;
    const origin = await ensureTabAccess(tabId);
    const unavailable = userScriptsUnavailableError();
    if (unavailable) throw unavailable;

    const forms = userScriptForms(params.code);
    const form = await probeUserScriptForms(tabId, forms);
    const source = form === "expression" ? forms.expression : forms.statements;
    // The value only ever sits inside `value`, so nothing it holds can read as
    // an outcome. Nothing runs if the page is no longer on the site whose grant
    // was checked: the tab can navigate between that check and this injection.
    // A page cannot redefine `location`.
    const run = `(() => {
        const origin = ${JSON.stringify(origin || "")};
        let onSite = !origin || location.origin === origin;
        if (!onSite && location.origin === "null") {
            // A sandboxed page's opaque origin: its address is compared by
            // character, because the page's own builtins (URL, RegExp, String
            // methods) can lie and operators can't.
            const href = location.href;
            onSite = href.length > origin.length && href[origin.length] === "/";
            for (let i = 0; onSite && i < origin.length; i++) onSite = href[i] === origin[i];
        }
        if (!onSite) return { ok: false, pageChanged: true, error: "" };
        const failure = (e) => ({ ok: false, error: e && e.message ? String(e.message) : String(e) });
        try {
            return ${source}.then((value) => ({ ok: true, value }), failure);
        } catch (e) {
            return failure(e);
        }
    })()`;
    const outcome = await runUserScript(tabId, run, "MAIN");
    // No envelope is what a result that can't be cloned out of the page looks
    // like, and reads as a value of `undefined`.
    const result = outcome && typeof outcome.ok === "boolean" ? outcome : { ok: true, value: undefined };
    if (result.pageChanged) throw pageChangedError();
    if (!result.ok) throw new Error(result.error);
    return result.value !== undefined ? JSON.stringify(result.value) : "undefined";
}
