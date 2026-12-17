// Reads one of the extension's source files as the JavaScript a browser runs.
// The sources are TypeScript that uses only syntax a type stripper can erase
// (`erasableSyntaxOnly`), so Node strips them here: each type becomes spaces,
// and every other character keeps its line and column. Shared by the build
// and the tests, which ask for a file by its built name, `x.js`.
import { existsSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

/** The built `x.js` from `x.ts` beside it, or `x.js` itself when there is no `.ts`. */
export function readExtensionSource(jsPath: string): string {
  const tsPath = jsPath.replace(/\.js$/, ".ts");
  if (tsPath !== jsPath && existsSync(tsPath)) {
    return stripTypeScriptTypes(readFileSync(tsPath, "utf8"), {
      mode: "strip",
    });
  }
  return readFileSync(jsPath, "utf8");
}
