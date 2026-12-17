// The options page: the riskier switches (off by default), a name for this
// profile, and the list of allowed sites.

const SWITCHES = [
  "allowNavigateAnywhere",
  "allowJavascript",
  "allowTrustedInput",
  "allowNativeInput",
];

async function renderOptions() {
  const stored = await api.storage.local.get([...SWITCHES, "profileName"]);
  for (const key of SWITCHES) {
    const box = document.getElementById(key) as HTMLInputElement;
    box.checked = stored[key] === true;
    box.onchange = () => api.storage.local.set({ [key]: box.checked });
  }
  const name = document.getElementById("profileName") as HTMLInputElement;
  name.value = String(stored.profileName ?? "");
  name.onchange = () =>
    api.storage.local.set({ profileName: name.value.trim() || null });

  // Real mouse and keyboard input is desktop Firefox's trusted input, which the
  // native host makes; Chromium uses the debugger switch below instead, and
  // Firefox for Android and Safari, which reach tabdeputy through
  // `tabdeputy serve`, have neither. On macOS the host has no native input yet.
  const { transport } = await ask({ type: "getState" });
  const { os } = await api.runtime.getPlatformInfo();
  const native = !debuggerOffered() && transport === "native" && os !== "mac";
  (document.getElementById("nativeRow") as HTMLElement).hidden = !native;
  (document.getElementById("nativeNote") as HTMLElement).hidden = !native;

  // Firefox has no debugger API, so the switch is Chromium's only.
  if (!debuggerOffered()) {
    (document.getElementById("trustedRow") as HTMLElement).hidden = true;
    (document.getElementById("trustedNote") as HTMLElement).hidden = true;
  }

  const { enabled } = await ask({ type: "getCliGrants" });
  (document.getElementById("cliStatus") as HTMLElement).textContent = enabled
    ? "On: tabdeputy allow asks for the PIN you set."
    : "Off.";
  (document.getElementById("cliOff") as HTMLElement).hidden = !enabled;

  const origins = await allowedSites();
  const sessionOnly = await sessionOnlySites();
  const list = document.getElementById("sites") as HTMLUListElement;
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
        renderOptions();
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

  const sensitive = await allowedSensitiveSites();
  const sensitiveList = document.getElementById(
    "sensitiveSites",
  ) as HTMLUListElement;
  sensitiveList.replaceChildren(
    ...sensitive.map((pattern) => {
      const li = document.createElement("li");
      li.textContent = pattern.replace(/\/\*$/, "");
      const remove = document.createElement("button");
      remove.textContent = "Remove";
      remove.onclick = async () => {
        await disallowSites([pattern]);
        renderOptions();
      };
      li.append(" ", remove);
      return li;
    }),
  );
  if (sensitive.length === 0) {
    const li = document.createElement("li");
    li.textContent = "None";
    sensitiveList.append(li);
  }
}

// Firefox for Android and Safari: where to reach `tabdeputy serve` (background-serve.ts).
async function renderServe() {
  const { transport } = await ask({ type: "getState" });
  if (transport !== "serve") return;
  (document.getElementById("serveSection") as HTMLElement).hidden = false;
  const stored = await ask({ type: "getServeSettings" });
  const port = document.getElementById("servePort") as HTMLInputElement;
  const code = document.getElementById("serveCode") as HTMLInputElement;
  port.value = String(stored.port);
  code.value = stored.code;
  const status = document.getElementById("serveStatus") as HTMLElement;
  // Shows the state once the connection succeeds or fails, or after 5 s.
  const show = async (tries = 1) => {
    const state = await ask({ type: "getState" });
    if (!state.connected && !state.error && tries < 10) {
      setTimeout(() => show(tries + 1), 500);
      return;
    }
    status.textContent = connectionText(state);
  };
  (document.getElementById("serveConnect") as HTMLElement).onclick =
    async () => {
      const number = Number(port.value);
      if (!Number.isInteger(number) || number < 1 || number > 65535) {
        status.textContent = "The port is a number from 1 to 65535.";
        return;
      }
      status.textContent = "Connecting...";
      await ask({
        type: "setServeSettings",
        port: number,
        code: code.value,
      });
      await show();
    };
  await show();
}

// Chrome refuses `debugger` as an optional permission, so the Chromium build
// asks for it at install and this switch decides whether tabdeputy uses it.
function debuggerOffered() {
  const permissions = api.runtime.getManifest().permissions ?? [];
  return permissions.includes("debugger");
}

(document.getElementById("allowAll") as HTMLElement).onclick = async () => {
  await allowSites(["<all_urls>"]);
  renderOptions();
};
(document.getElementById("removeAll") as HTMLElement).onclick = async () => {
  await disallowSites([
    ...new Set([
      ...(await chosenGrants()),
      ...(await allowedSites()),
      ...(await allowedSensitiveSites()),
    ]),
  ]);
  renderOptions();
};

// A site allowed from the popup, or a switch changed in another window, shows
// here without reloading the page.
api.storage.onChanged.addListener((_changes, area) => {
  if (area === "local" || area === "session") renderOptions();
});

// A site can be allowed from the command line only if the browser lets tabdeputy
// reach it, and the browser asks for that with a prompt, which needs a click.
// So this click asks once for every site. tabdeputy still counts only the sites
// allowed through it (`effectiveGrants`), so this widens nothing for agents.
// Asked before any await, which would use up the click.
(document.getElementById("cliSetPin") as HTMLElement).onclick = async () => {
  const input = document.getElementById("cliPin") as HTMLInputElement;
  const status = document.getElementById("cliStatus") as HTMLElement;
  const pin = input.value;
  input.value = "";
  if (pin.length < 6) {
    status.textContent = "The PIN needs at least 6 characters.";
    return;
  }
  const reachable = api.permissions.request({ origins: ["<all_urls>"] });
  if (!(await reachable)) {
    status.textContent =
      "Still off: the browser has to let tabdeputy reach websites for this to work. tabdeputy still uses only the sites you allow.";
    return;
  }
  const reply = await ask({
    type: "setCliPin",
    pin,
  });
  if (!reply.ok) status.textContent = reply.error;
  else renderOptions();
};
(document.getElementById("cliOff") as HTMLElement).onclick = async () => {
  await ask({ type: "setCliPin", pin: null });
  renderOptions();
};

// Without an answer from the background the page would stay half drawn and
// say nothing; say why instead.
function showLoadError(err: unknown) {
  const line = document.getElementById("loadError") as HTMLElement;
  line.hidden = false;
  line.textContent = `tabdeputy's background did not answer: ${(err as Error | null | undefined)?.message ?? err}`;
}
renderOptions().catch(showLoadError);
renderServe().catch(showLoadError);
