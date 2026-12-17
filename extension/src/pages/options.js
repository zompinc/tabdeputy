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

  // Real mouse and keyboard input is desktop Firefox's trusted input, which the
  // native host makes; Chromium uses the debugger switch below instead, and
  // Firefox for Android and Safari, which reach tabdeputy through
  // `tabdeputy serve`, have neither. On macOS the host has no native input yet.
  const { transport } = await ask({ type: "getState" });
  const { os } = await api.runtime.getPlatformInfo();
  const native = !debuggerOffered() && transport === "native" && os !== "mac";
  /** @type {HTMLElement} */ (document.getElementById("nativeRow")).hidden =
    !native;
  /** @type {HTMLElement} */ (document.getElementById("nativeNote")).hidden =
    !native;

  // Firefox has no debugger API, so the switch is Chromium's only.
  if (!debuggerOffered()) {
    /** @type {HTMLElement} */ (document.getElementById("trustedRow")).hidden =
      true;
    /** @type {HTMLElement} */ (document.getElementById("trustedNote")).hidden =
      true;
  }

  const { enabled } = await ask({ type: "getCliGrants" });
  /** @type {HTMLElement} */ (
    document.getElementById("cliStatus")
  ).textContent = enabled
    ? "On: tabdeputy allow asks for the PIN you set."
    : "Off.";
  /** @type {HTMLElement} */ (document.getElementById("cliOff")).hidden =
    !enabled;

  const origins = await allowedSites();
  const sessionOnly = await sessionOnlySites();
  const list = /** @type {HTMLUListElement} */ (
    document.getElementById("sites")
  );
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

  const sensitive = await allowedSensitiveSites();
  const sensitiveList = /** @type {HTMLUListElement} */ (
    document.getElementById("sensitiveSites")
  );
  sensitiveList.replaceChildren(
    ...sensitive.map((pattern) => {
      const li = document.createElement("li");
      li.textContent = pattern.replace(/\/\*$/, "");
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
  if (sensitive.length === 0) {
    const li = document.createElement("li");
    li.textContent = "None";
    sensitiveList.append(li);
  }
}

// Firefox for Android and Safari: where to reach `tabdeputy serve` (background-serve.js).
async function renderServe() {
  const { transport } = await ask({ type: "getState" });
  if (transport !== "serve") return;
  /** @type {HTMLElement} */ (document.getElementById("serveSection")).hidden =
    false;
  const stored = await ask({ type: "getServeSettings" });
  const port = /** @type {HTMLInputElement} */ (
    document.getElementById("servePort")
  );
  const code = /** @type {HTMLInputElement} */ (
    document.getElementById("serveCode")
  );
  port.value = String(stored.port);
  code.value = stored.code;
  const status = /** @type {HTMLElement} */ (
    document.getElementById("serveStatus")
  );
  // Shows the state once the connection succeeds or fails, or after 5 s.
  const show = async (tries = 1) => {
    const state = await ask({ type: "getState" });
    if (!state.connected && !state.error && tries < 10) {
      setTimeout(() => show(tries + 1), 500);
      return;
    }
    status.textContent = connectionText(state);
  };
  /** @type {HTMLElement} */ (document.getElementById("serveConnect")).onclick =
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

/** @type {HTMLElement} */ (document.getElementById("allowAll")).onclick =
  async () => {
    await allowSites(["<all_urls>"]);
    render();
  };
/** @type {HTMLElement} */ (document.getElementById("removeAll")).onclick =
  async () => {
    await disallowSites([
      ...new Set([
        ...(await chosenGrants()),
        ...(await allowedSites()),
        ...(await allowedSensitiveSites()),
      ]),
    ]);
    render();
  };

// A site allowed from the popup, or a switch changed in another window, shows
// here without reloading the page.
api.storage.onChanged.addListener((_changes, area) => {
  if (area === "local" || area === "session") render();
});

// A site can be allowed from the command line only if the browser lets tabdeputy
// reach it, and the browser asks for that with a prompt, which needs a click.
// So this click asks once for every site. tabdeputy still counts only the sites
// allowed through it (`effectiveGrants`), so this widens nothing for agents.
// Asked before any await, which would use up the click.
/** @type {HTMLElement} */ (document.getElementById("cliSetPin")).onclick =
  async () => {
    const input = /** @type {HTMLInputElement} */ (
      document.getElementById("cliPin")
    );
    const status = /** @type {HTMLElement} */ (
      document.getElementById("cliStatus")
    );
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
    else render();
  };
/** @type {HTMLElement} */ (document.getElementById("cliOff")).onclick =
  async () => {
    await ask({ type: "setCliPin", pin: null });
    render();
  };

// Without an answer from the background the page would stay half drawn and
// say nothing; say why instead.
/** @param {unknown} err */
function showLoadError(err) {
  const line = /** @type {HTMLElement} */ (
    document.getElementById("loadError")
  );
  line.hidden = false;
  line.textContent = `tabdeputy's background did not answer: ${/** @type {Error | null | undefined} */ (err)?.message ?? err}`;
}
render().catch(showLoadError);
renderServe().catch(showLoadError);
