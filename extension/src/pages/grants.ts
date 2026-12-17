// The record of the sites the user allowed through tabdeputy's own pages. The
// background counts a site only when it is in this record and the browser
// grants it too (see `effectiveGrants` in background-state.ts).

// The WebExtension API for the pages, which load grants.js first.
const api = globalThis.browser;

const USER_GRANTS_KEY = "userGrants";
// Sites that can show saved passwords, each allowed on its own
// (SENSITIVE_HOSTS in background-state.ts).
const SENSITIVE_GRANTS_KEY = "sensitiveGrants";

type ActiveTab = {
  tabId?: number;
  pattern?: string | null;
  origin: string | null;
  granted: boolean;
  sensitive?: boolean;
  https?: boolean;
  restricted: boolean;
  awaiting: boolean;
};

// A connected agent, as it introduced itself to the host.
type Server = {
  id: string | number;
  name?: string;
  folder?: string;
  client?: string;
};

type BridgeState = {
  connected: boolean;
  handle: string | null;
  hostVersion: string | null;
  servers: Server[];
  error: string | null;
  userDisconnected: boolean;
  transport: "native" | "serve";
  activeTab: ActiveTab;
  allSitesGranted: boolean;
};

type Done = { ok: true };

// What the background answers each message with (its onMessage handler in
// background-startup.ts).
type Replies = {
  getState: BridgeState;
  getServeSettings: { port: number; code: string };
  expectGrants: Done;
  forgetExpectedGrants: Done;
  getGrants: { grants: string[]; sensitive: string[]; sessionOnly: string[] };
  getCliGrants: { enabled: boolean };
  setCliPin: { ok: true; error?: undefined } | { ok: false; error: string };
  reconnect: Done;
  setServeSettings: Done;
  disconnectAll: Done;
};

/**
 * Asks the background, and throws when it doesn't answer or answers only with
 * an error, so a page can say why it can't show something.
 */
async function ask<K extends keyof Replies>(
  message: { type: K } & Record<string, unknown>,
): Promise<Replies[K]> {
  const reply = (await api.runtime.sendMessage(message)) as
    Record<string, unknown> | null | undefined;
  if (reply == null) throw new Error(`no answer to ${message.type}`);
  if (Object.keys(reply).length === 1 && typeof reply.error === "string") {
    throw new Error(`${message.type}: ${reply.error}`);
  }
  return reply as Replies[K];
}

/** The connection as the popup and options page say it. */
function connectionText(state: BridgeState) {
  if (state.connected) return `Connected as ${state.handle}.`;
  if (state.userDisconnected)
    return "Disconnected. Agents can't use this browser.";
  return `Not connected: ${state.error ?? "starting."}`;
}
// Sites allowed from the command line until the browser restarts.
const SESSION_GRANTS_KEY = "sessionGrants";

async function chosenGrants(): Promise<string[]> {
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
async function allowSites(patterns: string[]) {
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
async function allowSensitiveSite(pattern: string) {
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
async function disallowSites(patterns: string[]) {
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
