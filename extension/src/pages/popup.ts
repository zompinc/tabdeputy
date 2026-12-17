// The toolbar popup: connection state, the grant for the site in front, and the
// connected agents. Granting needs this click: the agent can't grant a site.

function serverLabel(s: Server) {
  const folder = s.folder ?? "";
  const leaf = folder.split(/[\\/]/).filter(Boolean).pop() ?? "";
  return s.name || leaf || `agent ${s.id}`;
}

function show(id: string, visible: boolean) {
  (document.getElementById(id) as HTMLElement).hidden = !visible;
}

async function renderPopup() {
  const state = await ask({ type: "getState" });
  const status = document.getElementById("status") as HTMLElement;
  status.textContent = connectionText(state);
  status.className = state.connected ? "" : "error";

  const site = state.activeTab;
  const siteState = document.getElementById("site-state") as HTMLElement;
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
  (document.getElementById("grant") as HTMLElement).onclick = () =>
    grant(site.pattern as string);
  (document.getElementById("grant-sensitive") as HTMLElement).onclick =
    async () => {
      await allowSensitiveSite(site.pattern as string);
      renderPopup();
    };
  (document.getElementById("revoke") as HTMLElement).onclick = () =>
    revoke(site.pattern as string);

  const list = document.getElementById("servers") as HTMLUListElement;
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

  (document.getElementById("meta") as HTMLElement).textContent =
    `Extension ${api.runtime.getManifest().version}` +
    (state.hostVersion ? `, host ${state.hostVersion}` : "");
}

async function grant(pattern: string) {
  await allowSites([pattern]);
  renderPopup();
}

async function revoke(pattern: string) {
  await disallowSites([pattern]);
  renderPopup();
}

(document.getElementById("disconnect") as HTMLElement).onclick = async () => {
  await ask({ type: "disconnectAll" });
  renderPopup();
};
(document.getElementById("reconnect") as HTMLElement).onclick = async () => {
  await ask({ type: "reconnect" });
  setTimeout(renderPopup, 500);
};
(document.getElementById("options") as HTMLElement).onclick = (e) => {
  e.preventDefault();
  api.runtime.openOptionsPage();
};

renderPopup();
