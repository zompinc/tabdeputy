"use strict";

// Redacting secrets from URLs, loaded both into the background script and,
// ahead of the other content scripts, into every page, which redacts the
// copy of the page read_page returns before cutting it to length.
//
// Plain function declarations and `var`s, so the file can be injected into a
// page again (the background does that when the content script has gone)
// without a redeclaration error.

// Credentials are redacted from a URL before it leaves the extension, wherever
// the URL turns up: tab listings, captured requests, trace events, link hrefs.
// A presigned download or an OAuth callback carries its credential in the query
// or fragment, and userinfo (`https://user:pw@host`) carries one in the
// authority.
//
// A parameter name is judged by its words, not by an exact list. Spelled out as
// a list it missed `auth_token`, `csrf_token`, `oauth_verifier` and anything
// else nobody had thought of; matched as a bare substring it would take
// `design` for `sig`. The name is percent-decoded first (`%74oken` is `token`),
// split on separators and camelCase (`X-Goog-Signature`, `accessToken`), and
// redacted when any word is one of SECRET_NAME_WORDS.
//
// Names that describe a secret rather than carrying one stay readable, which is
// what the last word is for: `token_type=bearer` and `password_hint=cat` are
// the token's type and a hint, and an agent shown `[redacted]` for either
// learns nothing. `code` is only treated as an OAuth code next to `state`;
// alone it is usually a SKU or coupon.
var SECRET_NAME_WORDS = new Set([
    "token", "secret", "key", "sig", "signature",
    "password", "passwd", "pwd", "passcode", "pass",
    "auth", "authorization", "session", "sid", "jwt",
    "otp", "ticket", "verifier", "credential", "credentials",
    "assertion", "bearer",
]);
// Joined words ending in one of these are caught too, for names run together
// (`accesstoken`, `clientsecret`). Short words are left out on purpose: `key`
// would take `monkey`.
var SECRET_NAME_SUFFIXES = [
    "token", "secret", "password", "passwd", "signature", "apikey", "sessionid", "sessid", "credential", "credentials",
    "samlresponse",
];
var DESCRIPTIVE_LAST_WORDS = new Set([
    "type", "hint", "length", "expires", "expiry", "ttl", "algorithm", "alg", "format", "endpoint", "url", "uri", "count", "name", "method",
]);
// The authority's userinfo, after a scheme or none (`//user:pw@host`). A browser
// reads a backslash as a slash in the special schemes, so `https:\\user:pw@host`
// is the same address.
var USERINFO = /^((?:[a-z][a-z0-9+.-]*:)?[\\/]{2})[^\\/?#]*@/i;

// A parameter is a name and a value, set off by `?`, `&`, `#` or `;`. The same
// four characters percent-encoded (`%3F`, `%26`, `%23`, `%3B`, and `%3D` for the
// equals sign) are read as well, because a URL carried inside another's value
// is encoded, and its token is no less a token for that. Twice-encoded text is
// not decoded.
var PARAMETER_NAME_CHARS = "(?:[^=&#?;%]|%(?!3[DdFfBb]|26|23))*";

/** @param {string} name */
function urlNameWords(name) {
    let decoded = name;
    try {
        decoded = decodeURIComponent(name.replace(/\+/g, " "));
    } catch { /* a malformed escape is matched as written */ }
    return decoded
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
}

/** @param {string[]} words */
function isSecretUrlName(words) {
    if (words.length === 0) return false;
    if (DESCRIPTIVE_LAST_WORDS.has(words[words.length - 1]) && words.length > 1) return false;
    const joined = words.join("");
    return words.some((word) => SECRET_NAME_WORDS.has(word))
        || SECRET_NAME_SUFFIXES.some((suffix) => joined.endsWith(suffix));
}

/** @param {string | null | undefined} url */
function redactUrlSecrets(url) {
    if (!url) return "";
    const noUserinfo = String(url).replace(USERINFO, "$1[redacted]@");
    // The query and fragment carry parameters, and `&` is legal in a path. A
    // path carries only `;name=value` parameters, handled on their own.
    const start = noUserinfo.search(/[?#]/);
    if (start === -1) return redactPathParameters(noUserinfo);
    return redactPathParameters(noUserinfo.slice(0, start)) + redactQueryParameters(noUserinfo.slice(start));
}

// `/app;jsessionid=ABC/page`: a servlet container's session id travels as a
// parameter on a path segment, where no query parser looks.
/** @param {string} path */
function redactPathParameters(path) {
    return path.replace(/;([^=;/\\]*)=([^;/\\]*)/g, (/** @type {string} */ whole, /** @type {string} */ name) =>
        isSecretUrlName(urlNameWords(name)) ? `;${name}=[redacted]` : whole
    );
}

/** @param {string} tail */
function redactQueryParameters(tail) {
    // A name follows `?`, `&`, `#` or `;`, so a hash-routed callback
    // (`#/cb?code=x`) is read the same as a plain query.
    const parameter = new RegExp(`([?&#;]|%3[FfBb]|%26|%23)(${PARAMETER_NAME_CHARS})(?:=|%3[Dd])`, "g");
    const hasState = [...tail.matchAll(parameter)].some((match) => {
        const words = urlNameWords(match[2]);
        return words.length === 1 && words[0] === "state";
    });
    // `state` with no value (`&state`) is still the OAuth state.
    const bareState = /(?:[?&#;]|%3[FfBb]|%26|%23)state(?=[&#;]|%26|%23|%3[Bb]|$)/i.test(tail);

    let redacted = "";
    let copied = 0;
    let match;
    while ((match = parameter.exec(tail)) !== null) {
        const words = urlNameWords(match[2]);
        const isCode = words.length === 1 && words[0] === "code" && (hasState || bareState);
        if (!isSecretUrlName(words) && !isCode) continue;
        // The value ends at the next separator. Scanning on from there, rather
        // than from the end of the name, keeps a `?token=` nested inside an
        // earlier parameter's value (`?next=/cb?token=x`) in view.
        const valueStart = parameter.lastIndex;
        const rest = tail.slice(valueStart).search(/[&#;]|%26|%23|%3[Bb]/);
        const valueEnd = rest === -1 ? tail.length : valueStart + rest;
        redacted += `${tail.slice(copied, valueStart)}[redacted]`;
        copied = valueEnd;
        parameter.lastIndex = valueEnd;
    }
    return redacted + tail.slice(copied);
}

// URLs inside free text, such as "Failed to load resource: ... https://...",
// or inside an attribute's value (a style's `url(...)`, JSON in a data
// attribute): any scheme (`wss:`), none (`//cdn/...`), and slashes escaped
// as JSON may write them (`https:\/\/`). Go's JSON writes `&` as `\u0026`,
// read here as the separator it is. Then any `?name=value` left over, as in a
// relative URL (`GET /api?access_token=...`).
var URL_IN_TEXT = /(?:[a-z][a-z0-9+.-]*:)?\\?\/\\?\/[^\s"'<>]+/gi;
var PARAMETER_IN_TEXT = /([?&;])([^\s=&#;?"'<>\\]+)=([^\s&#;"'<>\\]*)/g;

/** @param {string} text */
function redactUrlsInText(text) {
    return String(text)
        .replace(URL_IN_TEXT, (url) => redactUrlSecrets(url.replace(/\\u0026/gi, "&")))
        .replace(PARAMETER_IN_TEXT, (/** @type {string} */ whole, /** @type {string} */ separator, /** @type {string} */ name) =>
            isSecretUrlName(urlNameWords(name)) ? `${separator}${name}=[redacted]` : whole);
}
