// A minimal MCP client over stdio for the end-to-end checks: starts a tabdeputy
// server, initializes it, and calls tools. Also the pass/fail tally the checks
// share.
import { spawn } from "node:child_process";

/** A tool's result. `s` is its structured content, which each tool shapes. */
export type ToolResult = {
  error: boolean;
  code: string | undefined;
  text: string;
  s: any;
};
export type Tool = (name: string, args: object) => Promise<ToolResult>;

// Starts `exe` as an MCP server named `name` and initializes the session.
export async function connect(
  exe: string,
  name: string,
): Promise<{ tool: Tool; close: () => void }> {
  const child = spawn(exe, ["--name", name], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  let buffer = "";
  const waiting = new Map<number, (message: any) => void>();
  let next = 1;
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let i; (i = buffer.indexOf("\n")) >= 0;) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (line.trim()) {
        const message = JSON.parse(line);
        waiting.get(message.id)?.(message);
      }
    }
  });
  const rpc = (method: string, params: object): Promise<any> =>
    new Promise((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  // A tool's result: whether it failed, its error code, its text and its
  // structured content.
  const tool: Tool = async (toolName, args) => {
    const reply = await rpc("tools/call", { name: toolName, arguments: args });
    const result = reply.result ?? {};
    const s = result.structuredContent ?? {};
    return {
      error: result.isError === true,
      code: s.code ?? s.error?.code,
      text: (result.content ?? [])
        .filter((c: { type: string }) => c.type === "text")
        .map((c: { text: string }) => c.text)
        .join("\n"),
      s,
    };
  };

  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "e2e", version: "1" },
  });
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
  );
  return { tool, close: () => child.kill() };
}

// Prints each check and exits non-zero at `finish` if any failed.
export function checks(close: () => void) {
  let failures = 0;
  return {
    check(label: string, ok: boolean, detail?: unknown) {
      console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : `: ${detail}`}`);
      if (!ok) failures += 1;
    },
    finish(): never {
      close();
      process.exit(failures === 0 ? 0 : 1);
    },
  };
}

// Opens `url` in a new window of the first Firefox profile (or `wanted`), so
// nothing is sent to any other tab. Returns the new tab's handle, or null.
// Fails closed: a call naming no tab goes to whichever profile tabdeputy picks,
// which on a developer's computer is their own browser, so without a tab of
// the chosen profile nothing is opened at all.
export async function openTestTab(
  tool: Tool,
  url: string,
  wanted?: string,
): Promise<string | null> {
  const status = await tool("status", {});
  const profiles: { handle: string; browser: string }[] =
    JSON.parse(status.text).browsers ?? [];
  const profile = wanted
    ? profiles.find((b) => b.handle === wanted)?.handle
    : profiles.find((b) => b.browser === "firefox")?.handle;
  if (!profile) return null;
  const listed = await tool("tabs_context", { browser: profile });
  const anyTab = new RegExp(`^${profile}t\\d+$`);
  const ofProfile = (listed.s.tabs ?? []).find((t: { id: string }) =>
    anyTab.test(t.id),
  )?.id;
  if (!ofProfile) return null;
  return openIn(tool, url, ofProfile, profile);
}

async function openIn(
  tool: Tool,
  url: string,
  anyTab: string,
  profile: string,
): Promise<string | null> {
  // The profile's tab only chooses the browser; the test tab gets a window of
  // its own.
  const opened = await tool("tabs_create", {
    tabId: anyTab,
    newWindow: true,
    url,
  });
  const tabId = opened.s?.tab?.id;
  return tabId && tabId !== anyTab && tabId.startsWith(`${profile}t`)
    ? tabId
    : null;
}

// The text of the page's <pre> log, from a snapshot.
export async function pageLog(tool: Tool, tabId: string) {
  const page = await tool("snapshot", { tabId });
  const logged = /"tag":"pre"[^{}]*?"text":"((?:[^"\\]|\\.)*)"/.exec(
    page.text,
  )?.[1];
  return { log: logged ? JSON.parse(`"${logged}"`) : "", page };
}
