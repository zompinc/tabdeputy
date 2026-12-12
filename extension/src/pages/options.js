// The options page: the riskier switches (off by default), a name for this
// profile, and the list of allowed sites.

const SWITCHES = [
  "allowNavigateAnywhere",
  "allowJavascript",
  "allowTrustedInput",
  "allowNativeInput",
];

async function render() {
  const stored = await api.storage.local.get([...SWITCHES, "profileName"]);
  for (const key of SWITCHES) {
    const box = /** @type {HTMLInputElement} */ (document.getElementById(key));
    box.checked = stored[key] === true;
    box.onchange = () => api.storage.local.set({ [key]: box.checked });
  }
  const name = /** @type {HTMLInputElement} */ (
    document.getElementById("profileName")
  );
  name.value = String(stored.profileName ?? "");
  name.onchange = () =>
    api.storage.local.set({ profileName: name.value.trim() || null });

  // Real mouse and keyboard input is desktop Firefox's trusted input; Chromium
  // uses the debugger switch below instead, and Firefox for Android has
  // neither.
  const native = !debuggerOffered() && Boolean(api.runtime.connectNative);
  document.getElementById("nativeRow").hidden = !native;
  document.getElementById("nativeNote").hidden = !native;

  // Firefox has no debugger API, so the switch is Chromium's only.
  if (!debuggerOffered()) {
    document.getElementById("trustedRow").hidden = true;
    document.getElementById("trustedNote").hidden = true;
  }

  const { enabled } = await api.runtime.sendMessage({ type: "getCliGrants" });
  document.getElementById("cliStatus").textContent = enabled
    ? "On: tabhand allow asks for the PIN you set."
    : "Off.";
  document.getElementById("cliOff").hidden = !enabled;

  const origins = await allowedSites();
  const sessionOnly = await sessionOnlySites();
  const list = document.getElementById("sites");
  list.replaceChildren(
    ...origins.map((pattern) => {
      const li = document.createElement("li");
      li.textContent =
        (pattern === "<all_urls>"
          ? "Every site"
          : pattern.replace(/\/\*$/, "")) +
        (sessionOnly.includes(pattern) ? " (until the browser restarts)" : "");
      const remove = document.createElement("button");
      remove.textContent = "Remove";
      remove.onclick = async () => {
        await disallowSites([pattern]);
        render();
      };
      li.append(" ", remove);
      return li;
    }),
  );
  if (origins.length === 0) {
    const li = document.createElement("li");
    li.textContent = "None";
    list.append(li);
  }
}

// Chrome refuses `debugger` as an optional permission, so the Chromium build
// asks for it at install and this switch decides whether tabhand uses it.
// Firefox for Android: where to reach `tabhand serve` (background-serve.js).
async function renderServe() {
  if (api.runtime.connectNative) return;
  document.getElementById("serveSection").hidden = false;
  const stored = await api.storage.local.get(["servePort", "serveCode"]);
  const port = /** @type {HTMLInputElement} */ (
    document.getElementById("servePort")
  );
  const code = /** @type {HTMLInputElement} */ (
    document.getElementById("serveCode")
  );
  port.value = String(stored.servePort ?? 47390);
  code.value = String(stored.serveCode ?? "");
  const status = document.getElementById("serveStatus");
  const show = async () => {
    const state = await api.runtime.sendMessage({ type: "getState" });
    status.textContent = state.connected
      ? `Connected as ${state.handle}.`
      : (state.error ?? "Not connected.");
  };
  document.getElementById("serveConnect").onclick = async () => {
    const number = Number(port.value);
    if (!Number.isInteger(number) || number < 1 || number > 65535) {
      status.textContent = "The port is a number from 1 to 65535.";
      return;
    }
    await api.storage.local.set({
      servePort: number,
      serveCode: code.value.trim(),
    });
    status.textContent = "Connecting...";
    await api.runtime.sendMessage({ type: "serveSettingsChanged" });
    setTimeout(show, 1500);
  };
  await show();
}

function debuggerOffered() {
  const permissions = api.runtime.getManifest().permissions ?? [];
  return permissions.includes("debugger");
}

document.getElementById("allowAll").onclick = async () => {
  await allowSites(["<all_urls>"]);
  render();
};
document.getElementById("removeAll").onclick = async () => {
  await disallowSites([
    ...new Set([...(await chosenGrants()), ...(await allowedSites())]),
  ]);
  render();
};

// A site allowed from the popup, or a switch changed in another window, shows
// here without reloading the page.
api.storage.onChanged.addListener((_changes, area) => {
  if (area === "local" || area === "session") render();
});

// A site can be allowed from the command line only if the browser lets tabhand
// reach it, and the browser asks for that with a prompt, which needs a click.
// So this click asks once for every site. tabhand still counts only the sites
// allowed through it (`effectiveGrants`), so this widens nothing for agents.
// Asked before any await, which would use up the click.
document.getElementById("cliSetPin").onclick = async () => {
  const input = /** @type {HTMLInputElement} */ (
    document.getElementById("cliPin")
  );
  const status = document.getElementById("cliStatus");
  const pin = input.value;
  input.value = "";
  if (pin.length < 6) {
    status.textContent = "The PIN needs at least 6 characters.";
    return;
  }
  const reachable = api.permissions.request({ origins: ["<all_urls>"] });
  if (!(await reachable)) {
    status.textContent =
      "Still off: the browser has to let tabhand reach websites for this to work. tabhand still uses only the sites you allow.";
    return;
  }
  const reply = await api.runtime.sendMessage({
    type: "setCliPin",
    pin,
  });
  if (!reply.ok) status.textContent = reply.error;
  else render();
};
document.getElementById("cliOff").onclick = async () => {
  await api.runtime.sendMessage({ type: "setCliPin", pin: null });
  render();
};

render();
renderServe();
