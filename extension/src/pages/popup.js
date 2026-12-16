// The toolbar popup: connection state, the grant for the site in front, and the
// connected agents. Granting needs this click: the agent can't grant a site.

function serverLabel(s) {
  const folder = s.folder ?? "";
  const leaf = folder.split(/[\\/]/).filter(Boolean).pop() ?? "";
  return s.name || leaf || `agent ${s.id}`;
}

function show(id, visible) {
  document.getElementById(id).hidden = !visible;
}

async function render() {
  const state = await api.runtime.sendMessage({ type: "getState" });
  const status = document.getElementById("status");
  status.textContent = connectionText(state);
  status.className = state.connected ? "" : "error";

  const site = state.activeTab;
  const siteState = document.getElementById("site-state");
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
  document.getElementById("grant").onclick = () => grant(site.pattern);
  document.getElementById("grant-sensitive").onclick = async () => {
    await allowSensitiveSite(site.pattern);
    render();
  };
  document.getElementById("revoke").onclick = () => revoke(site.pattern);

  const list = document.getElementById("servers");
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

  document.getElementById("meta").textContent =
    `Extension ${api.runtime.getManifest().version}` +
    (state.hostVersion ? `, host ${state.hostVersion}` : "");
}

async function grant(pattern) {
  await allowSites([pattern]);
  render();
}

async function revoke(pattern) {
  await disallowSites([pattern]);
  render();
}

document.getElementById("disconnect").onclick = async () => {
  await api.runtime.sendMessage({ type: "disconnectAll" });
  render();
};
document.getElementById("reconnect").onclick = async () => {
  await api.runtime.sendMessage({ type: "reconnect" });
  setTimeout(render, 500);
};
document.getElementById("options").onclick = (e) => {
  e.preventDefault();
  api.runtime.openOptionsPage();
};

render();
