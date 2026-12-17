// Firefox trusted input, end to end, through a real tabdeputy server: opens the
// trusted test page in a new window of the Firefox profile, then clicks,
// hovers, types, drags and tries a refused shortcut, and checks what the page
// saw. Exits non-zero on any failure.
//
//   node native-input.mts <tabdeputy binary> [profile handle, such as b3]
//
// Without a handle it uses the first Firefox profile connected. It moves the
// real pointer and types on the real keyboard of the display it runs on.
import { checks, connect, openTestTab, pageLog } from "./mcp-client.mts";

const [exe, wanted] = process.argv.slice(2);
const PAGE = "http://127.0.0.1:47123/trusted.html";
// With EXPECT_REFUSED set to an error code (run while a screen locker holds the
// keyboard), every trusted call must fail with that code and the page must see
// nothing typed.
const EXPECT_REFUSED = process.env.EXPECT_REFUSED;

const { tool, close } = await connect(exe, "native-input-e2e");
const { check, finish } = checks(close);

const opened = await openTestTab(tool, PAGE, wanted);
if (!opened) check("the test tab opened in a Firefox profile", false, "no tab");
const tabId = opened ?? finish();
console.log(`test tab ${tabId}`);

// Real input waits for the window to be in front and the user idle 5 s,
// which includes after this test's own previous input.
async function trusted(name: string, args: object) {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const r = await tool(name, { tabId, trusted: true, ...args });
    const waitable = /native_input_not_front|native_input_user_active/.test(
      r.code ?? "",
    );
    if (!r.error || !waitable || Date.now() > deadline) return r;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

if (EXPECT_REFUSED) {
  for (const [name, args] of [
    ["type_text", { selector: "#t", text: "secret" }],
    ["press_key", { key: "Enter" }],
    ["click", { selector: "#b" }],
  ] as [string, object][]) {
    const r = await trusted(name, args);
    check(
      `${name} is refused while locked`,
      r.code === EXPECT_REFUSED,
      `${r.code} ${r.text}`,
    );
  }
  const page = await tool("snapshot", { tabId });
  check(
    "nothing reached the page",
    // A mouseover can be the earlier run's pointer, left where it hovered.
    !/secret|click trusted|keydown/.test(page.text),
    page.text.slice(0, 400),
  );
  await tool("close_tab", { tabId });
  finish();
}

const clicked = await trusted("click", { selector: "#b" });
check("trusted click", !clicked.error, clicked.text);
const hovered = await trusted("hover", { selector: "#hov" });
check("trusted hover", !hovered.error, hovered.text);
const typed = await trusted("type_text", {
  selector: "#t",
  text: "héllo wörld",
});
check("trusted typing", !typed.error, typed.text);
const refused = await trusted("press_key", { key: "Control+w" });
check(
  "Control+w is refused",
  refused.code === "native_key_refused",
  `${refused.code} ${refused.text}`,
);
const dragged = await trusted("drag", {
  fromSelector: "#drag",
  toSelector: "#drop",
});
check("trusted drag", !dragged.error, dragged.text);

// The page's <pre> log, whatever it saw first: a pointer left over the page
// by an earlier run logs a mouseover before the click.
const { log, page } = await pageLog(tool, tabId);
check("the page saw a trusted click", log.includes("click trusted=true"), log);
check(
  "the page saw a trusted hover with :hover",
  log.includes("mouseover trusted=true hoverCss=true"),
  log,
);
check("the page saw a trusted drop", log.includes("drop trusted=true"), log);
check(
  "the field holds the typed text",
  page.text.includes('"value":"héllo wörld"'),
  page.text.slice(0, 400),
);

await tool("close_tab", { tabId });
finish();
