# Working on tabdeputy

What to know before changing this repository, for people and coding agents alike. The README says how to build and run it; [docs/design.md](docs/design.md) says why it works the way it does.

## Before a pull request

Run every check the README lists under Build: `cargo clippy --all-targets -- -D warnings`, `cargo test`, `pnpm test` and `pnpm run typecheck`. The pre-commit hook (installed by `pnpm install`) runs only the formatters and, for extension changes, the type check.

A change in behavior updates docs/design.md where it describes that part, and docs/manual-tests.md when it changes what to check by hand.

A change to what agents may reach (site and frame grants, redaction, the options' switches), to anything that listens on the network (`serve`, MCP over HTTP, the hand-off page), to the updater or installers, or to what a tool returns from a page gets a security review before the pull request: `/security-review`, or a reviewer given the code but not the author's conclusions. It reads the promises docs/design.md makes about that part and tries to break each one, assuming the agent is hostile (it may have been prompt-injected) and has a shell as the user. The checks above prove the code does what was meant, not that what was meant is safe.

## Where things catch people out

- The extension's background files are classic scripts sharing one global, joined into one `background.js` in the order `scripts/build-extension.mjs` lists. A statement that runs while the script loads sees only what earlier files declared.
- The extension's scripts are not formatted by Prettier: `.prettierignore` leaves them out, but only when Prettier runs from the repository root. Run from a subfolder, it reformats them whole.
- One Firefox add-on serves desktop and Android. Without native messaging (Firefox for Android) it reaches `tabdeputy serve` over HTTP instead (background-serve.ts, src/serve.rs).
- The version comes from git through `version.json` (major.minor, then the commit height); never write a version number into a manifest or `Cargo.toml`.
- Mozilla signs the Firefox add-on only in a release (`release.yml`, run by hand); a pull request builds it unsigned.
- `scripts/release-notes.mjs` writes each release's notes. `pnpm run release-notes:preview [--html]` shows them locally in `artifacts/release-notes.md` (and `.html`, rendered by GitHub's markdown API); a pull request that changes it or `release.yml` previews them in its Release run's summary.
- The Android app needs the NDK and `cargo-ndk`; Termux runs the plain `aarch64-unknown-linux-musl` binary instead.

## Testing in a browser

tabdeputy acts in a real, signed-in browser. Test with a separate profile or a virtual machine, never in your everyday profile, and never act on tabs or sites you didn't open for the test.
