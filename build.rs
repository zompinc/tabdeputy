//! Build script: cargo runs it before compiling, like an `MSBuild` target that
//! runs before compilation. It stamps the version from git, as
//! `Nerdbank.GitVersioning` does for a .NET build, from `version.json`:
//! `TABDEPUTY_VERSION`, the informational version with the commit. It also
//! passes on `TABDEPUTY_TARGET`, the platform being built for. A packager
//! building from a source archive sets `TABDEPUTY_VERSION` instead, and
//! `TABDEPUTY_PACKAGE_MANAGER` to the package manager that owns updates.

use std::process::Command;

#[cfg(feature = "git-version")]
use nerdbank_gitversioning::{GitContext, GitEngine, VersionOracle};

fn main() {
    // A distribution building from a source archive, with no git history,
    // names the version itself.
    println!("cargo:rerun-if-env-changed=TABDEPUTY_VERSION");
    println!("cargo:rerun-if-env-changed=TABDEPUTY_PACKAGE_MANAGER");
    let packaged = std::env::var("TABDEPUTY_VERSION")
        .ok()
        .filter(|v| !v.is_empty());
    let version = packaged
        .map_or_else(nbgv_version, Ok)
        .unwrap_or_else(|reason| {
            // Not worth failing a build over, but worth saying why it looks odd.
            println!("cargo:warning=falling back to git describe: {reason}");
            git(&["describe", "--tags", "--always", "--dirty"])
                .unwrap_or_else(|| "0.0.0-unknown".to_owned())
        });
    println!("cargo:rustc-env=TABDEPUTY_VERSION={version}");
    // The platform, as release archives name it, for `tabdeputy update`.
    let target = std::env::var("TARGET").unwrap_or_default();
    println!("cargo:rustc-env=TABDEPUTY_TARGET={target}");

    println!("cargo:rerun-if-changed=version.json");
    // Rerun on a commit or checkout. In a worktree `.git` is a file, so ask
    // git where HEAD, its log and the index are rather than naming `.git/HEAD`.
    for path in ["HEAD", "logs/HEAD", "index"] {
        if let Some(p) = git(&["rev-parse", "--git-path", path]) {
            println!("cargo:rerun-if-changed={p}");
        }
    }
}

/// The version Nerdbank.GitVersioning calculates from `version.json` and the
/// number of commits since it last changed.
#[cfg(not(feature = "git-version"))]
fn nbgv_version() -> Result<String, String> {
    Err("built without the git-version feature: set TABDEPUTY_VERSION".to_owned())
}

/// The version Nerdbank.GitVersioning calculates from `version.json` and the
/// number of commits since it last changed.
#[cfg(feature = "git-version")]
fn nbgv_version() -> Result<String, String> {
    let context = GitContext::create(".", None, GitEngine::ReadOnly)
        .map_err(|e| format!("opening the repository: {e}"))?;
    let oracle =
        VersionOracle::new(&context, None).map_err(|e| format!("calculating the version: {e}"))?;
    Ok(oracle.assembly_informational_version())
}

fn git(args: &[&str]) -> Option<String> {
    let output = Command::new("git").args(args).output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}
