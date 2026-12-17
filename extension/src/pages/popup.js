// The toolbar popup: connection state, the grant for the site in front, and the
// connected agents. Granting needs this click: the agent can't grant a site.

/** @param {Server} s */
function serverLabel(s) {
  const folder = s.folder ?? "";
  const leaf = folder.split(/[\\/]/).filter(Boolean).pop() ?? "";
  return s.name || leaf || `agent ${s.id}`;
}

/**
 * @param {string} id
 * @param {boolean} visible
 */
function show(id, visible) {
  /** @type {HTMLElement} */ (document.getElementById(id)).hidden = !visible;
}

async function render() {
  const state = await ask({ type: "getState" });
  const status = /** @type {HTMLElement} */ (document.getElementById("status"));
  status.textContent = connectionText(state);
  status.className = state.connected ? "" : "error";

  const site = state.activeTab;
  const siteState = /** @type {HTMLElement} */ (
    document.getElementById("site-state")
  );
  show("grant", false);
  show("sensitive-warning", false);
  show("revoke", false);
  if (!site.origin || site.restricted) {
    siteState.textContent = "Agents can't use this page.";
  } else if (site.sensitive && !site.https) {
    siteState.textContent = `${site.origin}: not allowed. A site with passwords can be allowed only over https.`;
  } else if (site.granted) {
    siteState.textContent = site.sensitive
      ? `${site.origin}: allowed (a site with passwords, allowed on its own).`
      : state.allSitesGranted
        ? `${site.origin}: allowed (every site is allowed).`
        : `${site.origin}: allowed.`;
    show("revoke", site.sensitive || !state.allSitesGranted);
  } else {
    siteState.textContent = site.awaiting
      ? `${site.origin}: an agent is waiting for access.`
      : `${site.origin}: not allowed.`;
    show(site.sensitive ? "sensitive-warning" : "grant", true);
  }
  // These buttons show only for a site with an origin, which has a pattern.
  /** @type {HTMLElement} */ (document.getElementById("grant")).onclick = () =>
    grant(/** @type {string} */ (site.pattern));
  /** @type {HTMLElement} */ (
    document.getElementById("grant-sensitive")
  ).onclick = async () => {
    await allowSensitiveSite(/** @type {string} */ (site.pattern));
    render();
  };
  /** @type {HTMLElement} */ (document.getElementById("revoke")).onclick = () =>
    revoke(/** @type {string} */ (site.pattern));

  const list = /** @type {HTMLUListElement} */ (
    document.getElementById("servers")
  );
  list.replaceChildren(
    ...state.servers.map((s) => {
      const li = document.createElement("li");
      li.textContent = serverLabel(s);
      li.title = s.client ?? "";
      if (s.folder) {
        const folder = document.createElement("div");
        folder.className = "folder";
        folder.textContent = s.folder;
        li.append(folder);
      }
      return li;
    }),
  );
  if (state.servers.length === 0) {
    const li = document.createElement("li");
    li.textContent = "None";
    list.append(li);
  }
  show("disconnect", state.connected);
  show("reconnect", !state.connected);

  /** @type {HTMLElement} */ (document.getElementById("meta")).textContent =
    `Extension ${api.runtime.getManifest().version}` +
    (state.hostVersion ? `, host ${state.hostVersion}` : "");
}

/** @param {string} pattern */
async function grant(pattern) {
  await allowSites([pattern]);
  render();
}

/** @param {string} pattern */
async function revoke(pattern) {
  await disallowSites([pattern]);
  render();
}

/** @type {HTMLElement} */ (document.getElementById("disconnect")).onclick =
  async () => {
    await ask({ type: "disconnectAll" });
    render();
  };
/** @type {HTMLElement} */ (document.getElementById("reconnect")).onclick =
  async () => {
    await ask({ type: "reconnect" });
    setTimeout(render, 500);
  };
/** @type {HTMLElement} */ (document.getElementById("options")).onclick = (
  e,
) => {
  e.preventDefault();
  api.runtime.openOptionsPage();
};

render();
