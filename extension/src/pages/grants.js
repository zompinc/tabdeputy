// The record of the sites the user allowed through tabdeputy's own pages. The
// background counts a site only when it is in this record and the browser
// grants it too (see `effectiveGrants` in background-state.js).

// The WebExtension API for the pages, which load grants.js first.
const api = globalThis.browser;

const USER_GRANTS_KEY = "userGrants";
// Sites that can show saved passwords, each allowed on its own
// (SENSITIVE_HOSTS in background-state.js).
const SENSITIVE_GRANTS_KEY = "sensitiveGrants";

/**
 * @typedef {object} ActiveTab
 * @property {number} [tabId]
 * @property {string | null} [pattern]
 * @property {string | null} origin
 * @property {boolean} granted
 * @property {boolean} [sensitive]
 * @property {boolean} [https]
 * @property {boolean} restricted
 * @property {boolean} awaiting
 */

/**
 * A connected agent, as it introduced itself to the host.
 * @typedef {object} Server
 * @property {string | number} id
 * @property {string} [name]
 * @property {string} [folder]
 * @property {string} [client]
 */

/**
 * @typedef {object} BridgeState
 * @property {boolean} connected
 * @property {string | null} handle
 * @property {string | null} hostVersion
 * @property {Server[]} servers
 * @property {string | null} error
 * @property {boolean} userDisconnected
 * @property {"native" | "serve"} transport
 * @property {ActiveTab} activeTab
 * @property {boolean} allSitesGranted
 */

/** @typedef {{ ok: true }} Done */

/**
 * What the background answers each message with (its onMessage handler in
 * background-startup.js).
 * @typedef {object} Replies
 * @property {BridgeState} getState
 * @property {{ port: number, code: string }} getServeSettings
 * @property {Done} expectGrants
 * @property {Done} forgetExpectedGrants
 * @property {{ grants: string[], sensitive: string[], sessionOnly: string[] }} getGrants
 * @property {{ enabled: boolean }} getCliGrants
 * @property {{ ok: true, error?: undefined } | { ok: false, error: string }} setCliPin
 * @property {Done} reconnect
 * @property {Done} setServeSettings
 * @property {Done} disconnectAll
 */

/**
 * Asks the background, and throws when it doesn't answer or answers only with
 * an error, so a page can say why it can't show something.
 * @template {keyof Replies} K
 * @param {{ type: K } & Record<string, unknown>} message
 * @returns {Promise<Replies[K]>}
 */
async function ask(message) {
  const reply = /** @type {Record<string, unknown> | null | undefined} */ (
    await api.runtime.sendMessage(message)
  );
  if (reply == null) throw new Error(`no answer to ${message.type}`);
  if (Object.keys(reply).length === 1 && typeof reply.error === "string") {
    throw new Error(`${message.type}: ${reply.error}`);
  }
  return /** @type {Replies[K]} */ (reply);
}

/**
 * The connection as the popup and options page say it.
 * @param {BridgeState} state
 */
function connectionText(state) {
  if (state.connected) return `Connected as ${state.handle}.`;
  if (state.userDisconnected)
    return "Disconnected. Agents can't use this browser.";
  return `Not connected: ${state.error ?? "starting."}`;
}
// Sites allowed from the command line until the browser restarts.
const SESSION_GRANTS_KEY = "sessionGrants";

/** @returns {Promise<string[]>} */
async function chosenGrants() {
  const stored = await api.storage.local.get(USER_GRANTS_KEY);
  const chosen = stored[USER_GRANTS_KEY];
  return Array.isArray(chosen) ? chosen : [];
}

// Must run straight from the click: browsers only show the permission prompt
// in response to a user gesture, and an await before it uses that up. So the
// background is told what to expect without waiting: Chrome closes the popup
// when the prompt opens, and then the background records the grant when the
// browser reports it. The record below covers a grant the browser already held,
// which shows no prompt and reports nothing.
/** @param {string[]} patterns */
async function allowSites(patterns) {
  ask({ type: "expectGrants", origins: patterns }).catch(() => {});
  const granted = await api.permissions.request({
    origins: patterns,
  });
  if (!granted) return false;
  const chosen = await chosenGrants();
  await api.storage.local.set({
    [USER_GRANTS_KEY]: [...new Set([...chosen, ...patterns])],
  });
  return true;
}

// One sensitive site, after the popup's warning. Recorded apart from the
// others: the background counts it only from this record.
/** @param {string} pattern */
async function allowSensitiveSite(pattern) {
  api.runtime
    .sendMessage({ type: "expectGrants", origins: [pattern], sensitive: true })
    .catch(() => {});
  const granted = await api.permissions.request({ origins: [pattern] });
  if (!granted) {
    // Or a later grant of every site would record it without this click.
    await api.runtime
      .sendMessage({ type: "forgetExpectedGrants", origins: [pattern] })
      .catch(() => {});
    return false;
  }
  const stored = await api.storage.local.get(SENSITIVE_GRANTS_KEY);
  const chosen = Array.isArray(stored[SENSITIVE_GRANTS_KEY])
    ? stored[SENSITIVE_GRANTS_KEY]
    : [];
  await api.storage.local.set({
    [SENSITIVE_GRANTS_KEY]: [...new Set([...chosen, pattern])],
  });
  return true;
}

// Forgotten first, so the site stops counting even if the browser keeps the
// permission (it can't take back one that came from somewhere else). That
// includes a site allowed from the command line until the browser restarts.
/** @param {string[]} patterns */
async function disallowSites(patterns) {
  const chosen = await chosenGrants();
  await api.storage.local.set({
    [USER_GRANTS_KEY]: chosen.filter((pattern) => !patterns.includes(pattern)),
  });
  const stored = await api.storage.local.get(SENSITIVE_GRANTS_KEY);
  const sensitive = Array.isArray(stored[SENSITIVE_GRANTS_KEY])
    ? stored[SENSITIVE_GRANTS_KEY]
    : [];
  await api.storage.local.set({
    [SENSITIVE_GRANTS_KEY]: sensitive.filter(
      (pattern) => !patterns.includes(pattern),
    ),
  });
  const session = await api.storage.session.get(SESSION_GRANTS_KEY);
  const sessionList = Array.isArray(session[SESSION_GRANTS_KEY])
    ? session[SESSION_GRANTS_KEY]
    : [];
  await api.storage.session.set({
    [SESSION_GRANTS_KEY]: sessionList.filter(
      (pattern) => !patterns.includes(pattern),
    ),
  });
  try {
    await api.permissions.remove({ origins: patterns });
  } catch (_) {
    /* the record above is what counts */
  }
}

/** Of those, the ones allowed only until the browser restarts. */
async function sessionOnlySites() {
  const { sessionOnly = [] } = await ask({ type: "getGrants" });
  return sessionOnly;
}

/** The sensitive sites allowed one by one, as the background counts them. */
async function allowedSensitiveSites() {
  const { sensitive = [] } = await ask({ type: "getGrants" });
  return sensitive;
}

/** The sites in force, as the background counts them. */
async function allowedSites() {
  const { grants = [] } = await ask({ type: "getGrants" });
  return grants;
}
