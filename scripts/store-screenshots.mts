// Takes the store listings' screenshots (docs/store/popup.png and
// options.png, 1280x800) in a throwaway headless Edge, as
// docs/store-listing.md describes. Run it from the release commit, with that
// release's tabdeputy installed (`tabdeputy install`), so the versions shown
// are the ones being uploaded:
//
//   node scripts/store-screenshots.mts [--browser <path to msedge or chromium>]
//
// The extension is a test build that starts with https://example.net allowed,
// since a headless browser can't show the permission prompt. The browser's
// tabdeputy host gets its own data directory, so no agent of yours connects to
// it and none appears in the popup.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "https://example.net/";
const PORT = 9337;
const WIDTH = 1280;
const HEIGHT = 800;
// Drawn at 125%, as on a typical laptop, so the text is readable in the store.
const ZOOM = 1.25;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function browserPath() {
  const i = process.argv.indexOf("--browser");
  if (i > 0) return process.argv[i + 1];
  // Branded Chrome ignores --load-extension; Edge still honours it with the
  // feature below turned off.
  const edge =
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  if (existsSync(edge)) return edge;
  throw new Error(
    "no Edge found: pass --browser <msedge, Chromium or Chrome for Testing>",
  );
}

/** A target as Target.getTargets lists it. */
type TargetInfo = { targetId: string; type: string; url: string };

// The Chrome DevTools Protocol over the browser's WebSocket, with flat sessions.
// Replies are typed by the caller: the protocol is too large to describe here.
async function devtools() {
  let version: { webSocketDebuggerUrl: string } | undefined;
  for (let i = 0; i < 50 && !version; i++) {
    version = await fetch(`http://127.0.0.1:${PORT}/json/version`)
      .then((r) => r.json() as Promise<{ webSocketDebuggerUrl: string }>)
      .catch(() => sleep(200).then(() => undefined));
  }
  if (!version) throw new Error("the browser's DevTools port never answered");
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void }
  >();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
    else waiter.resolve(message.result);
  };
  const send = <T = any,>(
    method: string,
    params: object = {},
    sessionId?: string,
  ): Promise<T> =>
    new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  return {
    send,
    close: () => ws.close(),
    async attach(
      predicate: (target: TargetInfo) => boolean,
      what: string,
    ): Promise<string> {
      for (let i = 0; i < 50; i++) {
        const { targetInfos } = await send<{ targetInfos: TargetInfo[] }>(
          "Target.getTargets",
        );
        const target = targetInfos.find(predicate);
        if (target) {
          const { sessionId } = await send("Target.attachToTarget", {
            targetId: target.targetId,
            flatten: true,
          });
          return sessionId;
        }
        await sleep(200);
      }
      throw new Error(`${what} never appeared`);
    },
    async evaluate(sessionId: string, expression: string): Promise<any> {
      const { result, exceptionDetails } = await send(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
        sessionId,
      );
      if (exceptionDetails)
        throw new Error(
          exceptionDetails.exception?.description ?? exceptionDetails.text,
        );
      return result.value;
    },
  };
}

// A 1280x800 picture of the tab at ZOOM, in the light theme.
type Cdp = Awaited<ReturnType<typeof devtools>>;

async function frame(cdp: Cdp, sessionId: string, zoom = ZOOM) {
  await cdp.send(
    "Emulation.setDeviceMetricsOverride",
    {
      width: Math.round(WIDTH / zoom),
      height: Math.round(HEIGHT / zoom),
      deviceScaleFactor: zoom,
      mobile: false,
    },
    sessionId,
  );
  await cdp.send(
    "Emulation.setEmulatedMedia",
    { features: [{ name: "prefers-color-scheme", value: "light" }] },
    sessionId,
  );
}

async function capture(
  cdp: Cdp,
  sessionId: string,
  clip?: { x: number; y: number; width: number; height: number },
): Promise<string> {
  const { data } = await cdp.send(
    "Page.captureScreenshot",
    clip
      ? {
          format: "png",
          clip: { ...clip, scale: ZOOM },
          captureBeyondViewport: true,
        }
      : { format: "png" },
    sessionId,
  );
  return data;
}

execFileSync(process.execPath, [join(root, "scripts", "build-extension.mts")], {
  env: { ...process.env, TABDEPUTY_TEST_ORIGINS: `${SITE}*` },
  stdio: "inherit",
});
const extension = join(root, "artifacts", "extension-test", "chromium");

// A fresh profile every time: Edge disables an unpacked extension it finds in
// a reused one.
const scratch = mkdtempSync(join(tmpdir(), "tabdeputy-store-"));
const browser = spawn(
  browserPath(),
  [
    "--headless=new",
    `--user-data-dir=${join(scratch, "profile")}`,
    `--load-extension=${extension}`,
    "--disable-features=DisableLoadExtensionCommandLineSwitch",
    `--remote-debugging-port=${PORT}`,
    `--window-size=${WIDTH},${HEIGHT}`,
    "--no-first-run",
    "--hide-scrollbars",
    SITE,
  ],
  {
    env: { ...process.env, TABDEPUTY_DATA_DIR: join(scratch, "host") },
    stdio: "ignore",
  },
);

const cdp = await devtools();
try {
  // Edge's own extensions have workers too: find ours by its name.
  let worker: string | undefined;
  let extensionOrigin = "";
  for (let i = 0; i < 50 && !worker; i++) {
    const { targetInfos } = await cdp.send<{ targetInfos: TargetInfo[] }>(
      "Target.getTargets",
    );
    for (const t of targetInfos.filter((t) => t.type === "service_worker")) {
      const { sessionId } = await cdp.send("Target.attachToTarget", {
        targetId: t.targetId,
        flatten: true,
      });
      const name = await cdp
        .evaluate(sessionId, "chrome.runtime.getManifest().name")
        .catch(() => null);
      if (name?.startsWith("tabdeputy")) {
        worker = sessionId;
        extensionOrigin = t.url.split("/").slice(0, 3).join("/");
        break;
      }
    }
    if (!worker) await sleep(200);
  }
  if (!worker) throw new Error("the extension didn't load");
  const site = await cdp.attach(
    (t) => t.type === "page" && t.url.startsWith(SITE),
    "the page",
  );
  await frame(cdp, site);
  await sleep(2000);
  const page = await capture(cdp, site);

  // The popup, opened by the extension itself; wait until it has reached the
  // host and shows the site as allowed.
  await cdp.evaluate(worker, "chrome.action.openPopup()");
  const popup = await cdp.attach(
    (t) => t.url === `${extensionOrigin}/popup.html`,
    "the popup",
  );
  await cdp.send(
    "Emulation.setEmulatedMedia",
    { features: [{ name: "prefers-color-scheme", value: "light" }] },
    popup,
  );
  let text = "";
  for (
    let i = 0;
    i < 50 && !(text.includes("Connected as") && text.includes(": allowed."));
    i++
  ) {
    await sleep(200);
    text = await cdp.evaluate(
      popup,
      "render().then(() => document.body.innerText)",
    );
  }
  if (!text.includes(": allowed."))
    throw new Error(`the popup shows:\n${text}`);
  const box = await cdp.evaluate(
    popup,
    "(() => { const r = document.documentElement.getBoundingClientRect(); return { width: Math.ceil(r.width), height: Math.ceil(document.documentElement.scrollHeight) }; })()",
  );
  const popupImage = await capture(cdp, popup, { x: 0, y: 0, ...box });

  // The popup over the page, where the browser would draw it under its
  // toolbar button.
  const { targetId } = await cdp.send("Target.createTarget", {
    url: "about:blank",
  });
  const sheet = await cdp.attach((t) => t.targetId === targetId, "the new tab");
  await frame(cdp, sheet, 1);
  await cdp.evaluate(
    sheet,
    `new Promise((resolve) => {
      document.body.style.cssText = "margin:0;width:${WIDTH}px;height:${HEIGHT}px;overflow:hidden;background:url(data:image/png;base64,${page}) 0 0/${WIDTH}px ${HEIGHT}px no-repeat";
      const img = new Image();
      img.style.cssText = "position:absolute;top:8px;right:24px;border:1px solid #ccc;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.25)";
      img.onload = resolve;
      img.src = "data:image/png;base64,${popupImage}";
      document.body.append(img);
    })`,
  );
  writeFileSync(
    join(root, "docs", "store", "popup.png"),
    Buffer.from(await capture(cdp, sheet), "base64"),
  );

  // The options page as a new user sees it, with every riskier ability off.
  const { targetId: optionsId } = await cdp.send("Target.createTarget", {
    url: `${extensionOrigin}/options.html`,
  });
  const options = await cdp.attach(
    (t) => t.targetId === optionsId,
    "the options page",
  );
  await frame(cdp, options);
  await sleep(1000);
  await cdp.evaluate(
    options,
    "(async () => { for (const box of document.querySelectorAll('input[type=checkbox]:checked')) box.click(); await new Promise((r) => setTimeout(r, 500)); })()",
  );
  writeFileSync(
    join(root, "docs", "store", "options.png"),
    Buffer.from(await capture(cdp, options), "base64"),
  );
  console.log("wrote docs/store/popup.png and docs/store/options.png");
} finally {
  cdp.close();
  browser.kill();
  await sleep(1000);
  rmSync(scratch, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 500,
  });
}
