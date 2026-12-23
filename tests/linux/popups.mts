// A click that leads the page to window.open, end to end, through a real
// tabdeputy server, with the browser's pop-up blocker on. Chromium lets the
// content script open the blocked pop-up again, and the page must get the
// window and hear from it through its opener; Firefox blocks that too, and the
// click must say a pop-up was blocked. Exits non-zero on any failure.
//
//   node popups.mts <tabdeputy binary> [profile handle, such as b3]
import { checks, connect, openTestTab, pageLog } from "./mcp-client.mts";

const [exe, wanted] = process.argv.slice(2);
const PAGE = "http://127.0.0.1:47123/popup.html";

const { tool, close } = await connect(exe, "popups-e2e");
const { check, finish } = checks(close);

const opened = await openTestTab(tool, PAGE, wanted);
if (!opened) check("the test tab opened", false, "no tab");
const tabId = opened ?? finish();
const profile = /^b\d+/.exec(tabId)?.[0];
const status = JSON.parse((await tool("status", {})).text);
const browser: string =
  status.browsers?.find((b: { handle: string }) => b.handle === profile)
    ?.browser ?? "";
console.log(`test tab ${tabId} (${browser})`);

const clicked = await tool("click", { tabId, selector: "#open" });
check("the click succeeds", !clicked.error, clicked.text);

if (browser === "firefox") {
  const { log } = await pageLog(tool, tabId);
  check("Firefox blocked the pop-up", log.includes("open: got null"), log);
  check(
    "the click says the pop-up was blocked, with its address",
    /blocked a pop-up .*popup-form\.html/.test(clicked.text),
    clicked.text,
  );
} else {
  await tool("wait", { tabId, text: "pop-up says", timeout: 10 });
  const { log } = await pageLog(tool, tabId);
  check(
    "the page got the pop-up's window",
    log.includes("open: got a window"),
    log,
  );
  check(
    "the pop-up reached its opener",
    log.includes("pop-up says: hello"),
    log,
  );
  check(
    "the click reports nothing blocked",
    !/blocked/.test(clicked.text),
    clicked.text,
  );
  await tool("click", { tabId, selector: "#close" });
}

await tool("close_tab", { tabId });
finish();
