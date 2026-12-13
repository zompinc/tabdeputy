# Working on tabhand

Instructions for anyone changing this repository, people and coding agents alike. The README says how to build and run it; [docs/design.md](docs/design.md) says why it works the way it does.

## Before a pull request

Run every check the README lists under Build: `cargo clippy --all-targets -- -D warnings`, `cargo test`, `pnpm test` and `pnpm run typecheck`. The pre-commit hook (installed by `pnpm install`) runs only the formatters and, for extension changes, the type check.

A change in behavior updates docs/design.md where it describes that part, and docs/manual-tests.md when it changes what to check by hand.

## Git

- Work on a topic branch (`fix/...`, `feature/...`); never push to `master`. Pull requests are squash-merged.
- History is linear: rebase, never merge. Push a rewritten topic branch with `--force-with-lease`.
- A bug fix comes as two commits: first a test that fails, then the fix that makes it pass.
- Commit messages are short: the subject says what changed, a body only for a why the diff can't show.
- No AI attribution in commits or pull requests: no `Co-Authored-By:` lines for an AI account, no "Generated with" lines, no links to agent sessions.

## Writing

- Plain ASCII punctuation in code, docs and commit messages: no curly quotes, en or em dashes, or ellipsis characters.
- In Markdown, number every item of an ordered list `1.`.
- No absolute paths from your own machine in anything committed.

## Where things catch people out

- The extension's background files are classic scripts sharing one global, joined into one `background.js` in the order `scripts/build-extension.mjs` lists. A statement that runs while the script loads sees only what earlier files declared.
- One Firefox add-on serves desktop and Android. Without native messaging (Firefox for Android) it reaches `tabhand serve` over HTTP instead (background-serve.js, src/serve.rs).
- The version comes from git through `version.json` (major.minor, then the commit height); never write a version number into a manifest or `Cargo.toml`.
- Mozilla signs the Firefox add-on only in a release (`release.yml`, run by hand); a pull request builds it unsigned.
- The Android app needs the NDK and `cargo-ndk`; Termux runs the plain `aarch64-unknown-linux-musl` binary instead.

## Testing in a browser

tabhand acts in a real, signed-in browser. Test with a separate profile or a virtual machine, never in your everyday profile, and never act on tabs or sites you didn't open for the test.
