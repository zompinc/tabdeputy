// upload_file and drop_file, end to end, through a real tabdeputy server: opens
// the upload test page in a new window of the Firefox profile, sends files by
// path and by content, and checks that the page got every byte. Exits non-zero
// on any failure.
//
//   node files.mts <tabdeputy binary> [profile handle, such as b3]
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { checks, connect, openTestTab, pageLog } from "./mcp-client.mts";

const [exe, wanted] = process.argv.slice(2);
const PAGE = "http://127.0.0.1:47123/upload.html";

const { tool, close } = await connect(exe, "files-e2e");
const { check, finish } = checks(close);

// A small text file, and one of several chunks (512 KiB each).
const dir = mkdtempSync(join(tmpdir(), "tabdeputy-files-"));
const hello = join(dir, "hello.txt");
writeFileSync(hello, "hello");
const big = join(dir, "big.bin");
const bigBytes = Buffer.alloc(1_300_000);
for (let i = 0; i < bigBytes.length; i += 1) bigBytes[i] = (i * 7) % 251;
writeFileSync(big, bigBytes);
const sha = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex").slice(0, 16);
const line = (where: string, name: string, bytes: Buffer, type: string) =>
  `${where}: ${name} ${bytes.length} ${type} ${sha(bytes)}`;

const opened = await openTestTab(tool, PAGE, wanted);
if (!opened) check("the test tab opened in a Firefox profile", false, "no tab");
const tabId = opened ?? finish();
console.log(`test tab ${tabId}`);

// The page hashes each file before logging it, so wait for the line.
async function sawLine(label: string, expected: string) {
  await tool("wait", { tabId, text: expected, timeout: 15 });
  const { log } = await pageLog(tool, tabId);
  check(label, log.includes(expected), `wanted "${expected}" in:\n${log}`);
}

const one = await tool("upload_file", {
  tabId,
  selector: "#one",
  filePath: hello,
});
check("upload_file by path", !one.error, one.text);
await sawLine(
  "the input got the file",
  line("one", "hello.txt", Buffer.from("hello"), "text/plain"),
);

const many = await tool("upload_file", {
  tabId,
  selector: "#many",
  filePaths: [hello, big],
});
check("upload_file with two paths", !many.error, many.text);
await sawLine(
  "a file of several chunks arrived whole",
  line("many", "big.bin", bigBytes, "application/octet-stream"),
);

const tooMany = await tool("upload_file", {
  tabId,
  selector: "#one",
  filePaths: [hello, big],
});
check(
  "two files for a single-file input are refused",
  tooMany.error && /accepts one file/.test(tooMany.text),
  tooMany.text,
);

const json = Buffer.from('{"a":1}');
const inline = await tool("upload_file", {
  tabId,
  selector: "label",
  files: [{ name: "inline.json", data: json.toString("base64") }],
});
check("upload_file by content, at a <label>", !inline.error, inline.text);
await sawLine(
  "the labelled input got the file",
  line("one", "inline.json", json, "application/json"),
);

const dropped = await tool("drop_file", {
  tabId,
  selector: "#zone",
  filePath: big,
});
check("drop_file", !dropped.error, dropped.text);
await sawLine(
  "the drop zone got the file, with the entry API",
  `${line("drop", "big.bin", bigBytes, "application/octet-stream")} entry=true`,
);

// tabdeputy's data directory holds its token and pairing code.
const data =
  process.platform === "win32"
    ? join(process.env.LOCALAPPDATA ?? "", "tabdeputy")
    : join(
        process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
        "tabdeputy",
      );
mkdirSync(data, { recursive: true });
const secret = join(data, "files-e2e-secret.txt");
writeFileSync(secret, "secret");
const refused = await tool("upload_file", {
  tabId,
  selector: "#one",
  filePath: secret,
});
check(
  "a file in tabdeputy's data directory is refused",
  refused.code === "invalid_input" && /Refusing to read/.test(refused.text),
  `${refused.code} ${refused.text}`,
);

await tool("close_tab", { tabId });
finish();
