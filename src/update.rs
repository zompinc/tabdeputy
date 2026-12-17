//! `tabdeputy update`: replacing the installed copy with the latest release.
//!
//! The latest release's `SHA256SUMS` names every archive with its version, so
//! one small download says whether there is anything newer and what the
//! archive's hash must be. Downloading and unpacking use the system's `curl`
//! and `tar`, which Windows 10 and later, macOS and Linux all have, rather
//! than an HTTP client and archive readers built into tabdeputy. The new binary
//! then installs itself, as `tabdeputy install` from an unpacked release does.

use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

use anyhow::{Context, Result, bail};
use sha2::{Digest, Sha256};

use crate::install;

const RELEASES: &str = "https://github.com/zompinc/tabdeputy/releases";

/// The platform this binary was built for, as release archives name it.
const TARGET: &str = env!("TABDEPUTY_TARGET");

/// Updates the installed copy to the latest release, or to the same version
/// again with `force`.
///
/// # Errors
///
/// When a download, the hash check, unpacking or the install fails.
pub fn update(force: bool) -> Result<()> {
    if let Some(manager) = install::package_manager()? {
        bail!(
            "tabdeputy was installed with {}, which keeps it up to date: run {} instead.",
            manager.display_name(),
            manager.update_advice()
        );
    }
    let current = env!("TABDEPUTY_VERSION");
    let sums = fetch_text(&format!("{RELEASES}/latest/download/SHA256SUMS"))?;
    let target = release_target(TARGET);
    let latest = find_archive(&sums, &target)
        .with_context(|| format!("the latest release has no build for {target}; see {RELEASES}"))?;
    if !force && !is_newer(&latest.version, current) {
        println!(
            "tabdeputy {current} is up to date (latest release: {}).",
            latest.version
        );
        return Ok(());
    }
    if is_newer(&latest.version, current) {
        println!("Updating tabdeputy {current} to {}.", latest.version);
    } else {
        println!(
            "Replacing tabdeputy {current} with release {}, which is not newer (--force).",
            latest.version
        );
    }

    let work = new_work_dir(&std::env::temp_dir())?;
    let result = download_and_install(&latest, &work);
    let _ = fs::remove_dir_all(&work);
    result?;

    println!(
        "\nRestart your MCP clients and browsers to use the new version. Firefox updates its add-on by itself; for Chromium, load tabdeputy-extension-{}-chromium.zip from {RELEASES}/latest in place of the old folder.",
        latest.version
    );
    Ok(())
}

/// A new folder in `base` to download and unpack into, with a random name and
/// on Unix private to this user. The temp directory is shared on Linux, so a
/// folder someone else made first, or could guess, would let them swap the
/// program between the checksum check and running it: creating it fails if
/// the name is taken.
fn new_work_dir(base: &Path) -> Result<PathBuf> {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|e| anyhow::anyhow!("no random numbers: {e}"))?;
    let work = base.join(format!("tabdeputy-update-{}", hex(&random)));
    #[cfg(unix)]
    let made = {
        use std::os::unix::fs::DirBuilderExt as _;
        fs::DirBuilder::new().mode(0o700).create(&work)
    };
    #[cfg(not(unix))]
    let made = fs::DirBuilder::new().create(&work);
    made.with_context(|| format!("creating {}", work.display()))?;
    Ok(work)
}

fn download_and_install(archive: &Archive, work: &Path) -> Result<()> {
    let file = work.join(&archive.name);
    let url = format!("{RELEASES}/download/v{}/{}", archive.version, archive.name);
    run(Command::new("curl")
        .args(["-fsSL", "--retry", "2", "-o"])
        .arg(&file)
        .arg(&url))
    .with_context(|| format!("downloading {url}"))?;

    let bytes = fs::read(&file).with_context(|| format!("reading {}", file.display()))?;
    let hash = hex(&Sha256::digest(&bytes));
    if hash != archive.sha256 {
        bail!(
            "{} doesn't match SHA256SUMS (expected {}, got {hash}); nothing was changed",
            archive.name,
            archive.sha256
        );
    }

    run(Command::new(tar())
        .arg("-xf")
        .arg(&file)
        .arg("-C")
        .arg(work))
    .with_context(|| format!("unpacking {}", archive.name))?;
    let exe = work
        .join(
            archive
                .name
                .trim_end_matches(".zip")
                .trim_end_matches(".tar.gz"),
        )
        .join(if cfg!(windows) {
            "tabdeputy.exe"
        } else {
            "tabdeputy"
        });
    if !exe.is_file() {
        bail!("{} has no {}", archive.name, exe.display());
    }

    // The new binary installs itself, keeping any extension IDs the current
    // install was given.
    let mut install = Command::new(&exe);
    install.arg("install").env(install::UPDATING, "1");
    for id in install::extra_extension_ids() {
        install.arg("--extension-id").arg(id);
    }
    run(&mut install).context("installing the new version")
}

/// The release build for `target`. Linux releases are static musl builds,
/// which also replace a binary built from source against glibc.
fn release_target(target: &str) -> String {
    target.replace("-linux-gnu", "-linux-musl")
}

/// Windows' own tar, which reads zip, rather than any other `tar` on `PATH`
/// (Git's can't).
fn tar() -> PathBuf {
    if cfg!(windows) {
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
        PathBuf::from(root).join("System32").join("tar.exe")
    } else {
        PathBuf::from("tar")
    }
}

fn fetch_text(url: &str) -> Result<String> {
    let output = Command::new("curl")
        .args(["-fsSL", "--retry", "2", url])
        .output()
        .context("running curl")?;
    if !output.status.success() {
        bail!(
            "downloading {url}: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    String::from_utf8(output.stdout).with_context(|| format!("{url} is not text"))
}

fn run(command: &mut Command) -> Result<()> {
    let status = command
        .status()
        .with_context(|| format!("running {}", command.get_program().to_string_lossy()))?;
    if !status.success() {
        bail!(
            "{} failed ({status})",
            command.get_program().to_string_lossy()
        );
    }
    Ok(())
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::new(), |mut out, b| {
        let _ = write!(out, "{b:02x}");
        out
    })
}

/// A file of the latest release, as `SHA256SUMS` lists it.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub(crate) struct Archive {
    pub name: String,
    pub version: String,
    pub sha256: String,
}

/// The first file in a `SHA256SUMS` file, whose lines are `<hash>  <name>`,
/// for which `version` finds a version in its name.
fn find_file(sums: &str, version: impl Fn(&str) -> Option<&str>) -> Option<Archive> {
    sums.lines().find_map(|line| {
        let (hash, name) = line.split_once(char::is_whitespace)?;
        // sha256sum marks a file read in binary mode with a leading `*`.
        let name = name.trim().trim_start_matches('*');
        Some(Archive {
            version: version(name)?.to_owned(),
            name: name.to_owned(),
            sha256: hash.to_ascii_lowercase(),
        })
    })
}

/// The binary archive for `target`: `tabdeputy-<version>-<target>.<zip or
/// tar.gz>`.
fn find_archive(sums: &str, target: &str) -> Option<Archive> {
    let suffix = format!("-{target}");
    find_file(sums, |name| {
        name.strip_suffix(".zip")
            .or_else(|| name.strip_suffix(".tar.gz"))?
            .strip_prefix("tabdeputy-")?
            .strip_suffix(&suffix)
    })
}

/// The Android app, `tabdeputy-android-<version>.apk`, if it is newer than the
/// running `current` version.
#[cfg_attr(
    not(any(target_os = "android", test)),
    expect(dead_code, reason = "only the Android app updates itself this way")
)]
pub(crate) fn newer_apk(sums: &str, current: &str) -> Option<Archive> {
    find_file(sums, |name| {
        name.strip_prefix("tabdeputy-android-")?
            .strip_suffix(".apk")
            .filter(|version| is_plain_version(version))
    })
    .filter(|apk| is_newer(&apk.version, current))
}

/// Whether `version` is exactly `<major>.<minor>.<patch>`, digits only, as a
/// release names its files. The Android app puts the name in a URL.
fn is_plain_version(version: &str) -> bool {
    let parts: Vec<&str> = version.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

/// Whether release `latest` is newer than the running `current` version.
/// Both are major.minor.patch, `current` perhaps with `+<commit>` or a
/// `-<prerelease>` suffix; a prerelease of a version is older than it.
fn is_newer(latest: &str, current: &str) -> bool {
    fn parse(version: &str) -> Option<([u64; 3], bool)> {
        let version = version.split('+').next()?;
        let (numbers, prerelease) = match version.split_once('-') {
            Some((numbers, _)) => (numbers, true),
            None => (version, false),
        };
        let mut parts = numbers.split('.').map(str::parse::<u64>);
        let parsed = [
            parts.next()?.ok()?,
            parts.next()?.ok()?,
            parts.next()?.ok()?,
        ];
        Some((parsed, prerelease))
    }
    match (parse(latest), parse(current)) {
        (Some((l, l_pre)), Some((c, c_pre))) => l > c || (l == c && c_pre && !l_pre),
        // A version that can't be read (a build outside git): offer the release.
        (Some(_), None) => true,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// On a shared computer another user can create a folder in the temp
    /// directory first, and the updater would then run what they put there.
    #[test]
    fn the_work_folder_is_new_unguessable_and_private() {
        let base = std::env::temp_dir().join(format!("tabdeputy-work-test-{}", std::process::id()));
        fs::create_dir_all(&base).unwrap();
        let first = new_work_dir(&base).unwrap();
        let second = new_work_dir(&base).unwrap();
        assert_ne!(first, second, "each update gets a folder of its own");
        assert!(
            !first
                .file_name()
                .unwrap()
                .to_string_lossy()
                .contains(&std::process::id().to_string()),
            "the name must not be guessable from the process id"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(
                fs::metadata(&first).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
        fs::remove_dir_all(&base).unwrap();
    }

    const SUMS: &str = "\
1111  tabdeputy-0.2.3-aarch64-apple-darwin.tar.gz
2222  tabdeputy-0.2.3-x86_64-pc-windows-msvc.zip
3333  tabdeputy-0.2.3-x86_64-unknown-linux-musl.tar.gz
4444  tabdeputy-extension-0.2.3-chromium.zip
5555  tabdeputy-firefox-0.2.3.xpi
6666  tabdeputy-android-0.2.3.aab
7777  tabdeputy-android-0.2.3.apk
";

    #[test]
    fn finds_the_archive_for_this_platform() {
        assert_eq!(
            find_archive(SUMS, "x86_64-pc-windows-msvc"),
            Some(Archive {
                name: "tabdeputy-0.2.3-x86_64-pc-windows-msvc.zip".to_owned(),
                version: "0.2.3".to_owned(),
                sha256: "2222".to_owned(),
            })
        );
        assert_eq!(
            find_archive(SUMS, "x86_64-unknown-linux-musl").map(|a| a.name),
            Some("tabdeputy-0.2.3-x86_64-unknown-linux-musl.tar.gz".to_owned())
        );
        assert_eq!(find_archive(SUMS, "riscv64gc-unknown-linux-gnu"), None);
    }

    #[test]
    fn finds_a_newer_android_app() {
        assert_eq!(
            newer_apk(SUMS, "0.2.2+4f5ab00466"),
            Some(Archive {
                name: "tabdeputy-android-0.2.3.apk".to_owned(),
                version: "0.2.3".to_owned(),
                sha256: "7777".to_owned(),
            })
        );
        assert_eq!(newer_apk(SUMS, "0.2.3+969c348d3b"), None);
        assert_eq!(
            newer_apk("2222  tabdeputy-0.2.3-x86_64-pc-windows-msvc.zip", "0.2.2"),
            None
        );
    }

    /// The app saves the file under its name and asks for it by name, so a
    /// name must be exactly `tabdeputy-android-<major>.<minor>.<patch>.apk`.
    #[test]
    fn an_android_app_with_an_odd_name_is_not_offered() {
        for name in [
            "tabdeputy-android-99.0.0+/../../x.apk",
            "tabdeputy-android-99.0.0-beta.apk",
            "tabdeputy-android-99.0.apk",
            "tabdeputy-android-99.0.0.0.apk",
            "tabdeputy-android-99..0.apk",
        ] {
            assert_eq!(newer_apk(&format!("7777  {name}"), "0.2.2"), None, "{name}");
        }
    }

    #[test]
    fn a_glibc_build_updates_to_the_musl_release() {
        assert_eq!(
            release_target("x86_64-unknown-linux-gnu"),
            "x86_64-unknown-linux-musl"
        );
        assert_eq!(
            release_target("aarch64-apple-darwin"),
            "aarch64-apple-darwin"
        );
    }

    #[test]
    fn compares_versions() {
        assert!(is_newer("0.2.3", "0.2.2+4f5ab00466"));
        assert!(is_newer("0.10.0", "0.9.9"));
        assert!(!is_newer("0.2.3", "0.2.3+969c348d3b"));
        assert!(!is_newer("0.2.3", "0.2.4+90f1e14c04"));
        assert!(is_newer("0.2.3", "0.2.3-beta"));
        assert!(is_newer("0.2.3", "0.0.0-unknown"));
        assert!(is_newer("0.2.3", "4f5ab00"));
    }

    #[test]
    fn hashes_print_as_lowercase_hex() {
        assert_eq!(hex(&[0x0a, 0xff]), "0aff");
    }
}
