//! `tabdeputy install`, `uninstall` and `doctor`: registering the native
//! messaging host with each browser.
//!
//! `install` copies this binary into the data directory and registers that
//! copy, so a browser running the host never locks the file a build writes.

use std::{
    fs,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result};
use serde_json::json;

use crate::{ipc, paths};

/// The native messaging host name the extension passes to `connectNative`.
pub const HOST_NAME: &str = "com.zomp.tabdeputy";

/// The Chromium extension ID fixed by the `key` in the Chromium manifest.
pub const CHROMIUM_EXTENSION_ID: &str = "lenpbphmebmicppmmcmcknfenmobjmmn";

/// The ID the Chrome Web Store gave tabdeputy's listing, whose package has no
/// `key`.
pub const CHROME_WEB_STORE_ID: &str = "fefhemmcbnjlepepdgdldmemplebbcmc";

/// The Chromium extension IDs every install allows to start the host.
const CHROMIUM_IDS: [&str; 2] = [CHROMIUM_EXTENSION_ID, CHROME_WEB_STORE_ID];

/// Set by `tabdeputy update` for the install it runs.
pub const UPDATING: &str = "TABDEPUTY_UPDATING";

/// The Firefox add-on ID in the Firefox manifest.
pub const FIREFOX_EXTENSION_ID: &str = "tabdeputy@zomp.com";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Family {
    Chromium,
    Firefox,
}

struct Browser {
    name: &'static str,
    family: Family,
    /// Windows: the key under `HKEY_CURRENT_USER` whose subkey `HOST_NAME`
    /// names the manifest.
    #[cfg_attr(not(windows), expect(dead_code, reason = "read only on Windows"))]
    registry: &'static str,
    /// Linux: directory, relative to home, that holds host manifests.
    #[cfg_attr(windows, expect(dead_code, reason = "read only on macOS and Linux"))]
    linux_dir: &'static str,
    /// macOS: the same, relative to `~/Library/Application Support`.
    #[cfg_attr(windows, expect(dead_code, reason = "read only on macOS and Linux"))]
    macos_dir: &'static str,
}

const BROWSERS: &[Browser] = &[
    Browser {
        name: "Chrome",
        family: Family::Chromium,
        registry: r"Software\Google\Chrome\NativeMessagingHosts",
        linux_dir: ".config/google-chrome/NativeMessagingHosts",
        macos_dir: "Google/Chrome/NativeMessagingHosts",
    },
    Browser {
        name: "Chromium",
        family: Family::Chromium,
        registry: r"Software\Chromium\NativeMessagingHosts",
        linux_dir: ".config/chromium/NativeMessagingHosts",
        macos_dir: "Chromium/NativeMessagingHosts",
    },
    Browser {
        name: "Edge",
        family: Family::Chromium,
        registry: r"Software\Microsoft\Edge\NativeMessagingHosts",
        linux_dir: ".config/microsoft-edge/NativeMessagingHosts",
        macos_dir: "Microsoft Edge/NativeMessagingHosts",
    },
    Browser {
        name: "Brave",
        family: Family::Chromium,
        registry: r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts",
        linux_dir: ".config/BraveSoftware/Brave-Browser/NativeMessagingHosts",
        macos_dir: "BraveSoftware/Brave-Browser/NativeMessagingHosts",
    },
    Browser {
        name: "Firefox",
        family: Family::Firefox,
        registry: r"Software\Mozilla\NativeMessagingHosts",
        linux_dir: ".mozilla/native-messaging-hosts",
        macos_dir: "Mozilla/NativeMessagingHosts",
    },
];

fn installed_exe() -> Result<PathBuf> {
    let name = if cfg!(windows) {
        "tabdeputy.exe"
    } else {
        "tabdeputy"
    };
    Ok(paths::data_dir()?.join("bin").join(name))
}

fn manifest_json(family: Family, exe: &Path, extra_ids: &[String]) -> serde_json::Value {
    let mut manifest = json!({
        "name": HOST_NAME,
        "description": "tabdeputy native messaging host",
        "path": exe,
        "type": "stdio",
    });
    match family {
        Family::Chromium => {
            let origins: Vec<String> = CHROMIUM_IDS
                .into_iter()
                .chain(
                    extra_ids
                        .iter()
                        .map(String::as_str)
                        .filter(|id| !id.contains('@')),
                )
                .map(|id| format!("chrome-extension://{id}/"))
                .collect();
            manifest["allowed_origins"] = json!(origins);
        }
        Family::Firefox => {
            let ids: Vec<&str> = std::iter::once(FIREFOX_EXTENSION_ID)
                .chain(
                    extra_ids
                        .iter()
                        .map(String::as_str)
                        .filter(|id| id.contains('@')),
                )
                .collect();
            manifest["allowed_extensions"] = json!(ids);
        }
    }
    manifest
}

/// A package manager that installs tabdeputy and runs `tabdeputy install` after
/// each install or upgrade. It owns updates: `tabdeputy update` refuses and
/// names its command instead, so the two don't replace each other's files.
#[derive(Clone, Copy, Debug, PartialEq, Eq, clap::ValueEnum)]
pub enum PackageManager {
    Scoop,
    Winget,
    Chocolatey,
    /// Termux's `pkg`, which builds tabdeputy with `TABDEPUTY_PACKAGE_MANAGER`
    /// set rather than running a script.
    Termux,
}

impl PackageManager {
    const ALL: [Self; 4] = [Self::Scoop, Self::Winget, Self::Chocolatey, Self::Termux];

    fn name(self) -> &'static str {
        match self {
            Self::Scoop => "scoop",
            Self::Winget => "winget",
            Self::Chocolatey => "chocolatey",
            Self::Termux => "termux",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Scoop => "Scoop",
            Self::Winget => "winget",
            Self::Chocolatey => "Chocolatey",
            Self::Termux => "Termux",
        }
    }

    /// The package manager a `managed-by` file names.
    fn parse(recorded: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|manager| manager.name() == recorded.trim())
    }

    /// What updates tabdeputy through this package manager. winget can't run
    /// a script after an upgrade, so `tabdeputy install` registers the new
    /// copy by hand there.
    pub fn update_advice(self) -> &'static str {
        match self {
            Self::Scoop => "`scoop update tabdeputy`",
            Self::Winget => "`winget upgrade Zomp.tabdeputy`, then `tabdeputy install`",
            Self::Chocolatey => "`choco upgrade tabdeputy`",
            Self::Termux => "`pkg upgrade tabdeputy`",
        }
    }

    /// The package manager whose folder holds `exe`, for one that can't say
    /// so itself: winget's portable packages live under
    /// `%LOCALAPPDATA%\Microsoft\WinGet\Packages`, and run no script.
    fn holding(exe: &Path) -> Option<Self> {
        let path = exe.to_string_lossy().to_lowercase().replace('/', "\\");
        path.contains("\\microsoft\\winget\\packages\\")
            .then_some(Self::Winget)
    }
}

/// Where the package manager that owns this install is recorded.
const MANAGED_BY_FILE: &str = "managed-by";

/// The package manager that installed tabdeputy, if one did.
///
/// # Errors
///
/// Only for failures to work out the data directory.
pub fn package_manager() -> Result<Option<PackageManager>> {
    // A distribution's package names its manager when it builds tabdeputy.
    if let Some(manager) = option_env!("TABDEPUTY_PACKAGE_MANAGER").and_then(PackageManager::parse)
    {
        return Ok(Some(manager));
    }
    let file = paths::data_dir()?.join(MANAGED_BY_FILE);
    Ok(PackageManager::parse(
        &fs::read_to_string(file).unwrap_or_default(),
    ))
}

/// Copies this binary into the data directory and registers it with every
/// supported browser for the current user.
///
/// `extra_ids` adds extension IDs allowed to start the host, such as a store
/// build's: an ID with `@` is a Firefox add-on ID, any other a Chromium one.
/// `managed_by` records the package manager that ran this, or that holds this
/// binary; a plain install from anywhere else clears it, as the user has then
/// taken the install over.
///
/// # Errors
///
/// When a file or registry key cannot be written.
pub fn install(extra_ids: &[String], managed_by: Option<PackageManager>) -> Result<()> {
    let exe = installed_exe()?;
    let bin = exe.parent().context("installed path has no parent")?;
    paths::create_private_dir(bin)?;
    let current = std::env::current_exe().context("finding this executable")?;
    let managed_by = managed_by.or_else(|| {
        PackageManager::holding(&fs::canonicalize(&current).unwrap_or_else(|_| current.clone()))
    });
    if fs::canonicalize(&current).ok() != fs::canonicalize(&exe).ok() {
        // A running host keeps the old file open on Windows; move it aside
        // rather than failing, and clean it up next time.
        let old = exe.with_extension("old");
        let _ = fs::remove_file(&old);
        if exe.exists() {
            fs::rename(&exe, &old)
                .with_context(|| format!("moving the previous {} aside", exe.display()))?;
        }
        fs::copy(&current, &exe).with_context(|| format!("copying to {}", exe.display()))?;
    }
    println!("Installed {}", exe.display());

    let data = paths::data_dir()?;
    let marker = data.join(MANAGED_BY_FILE);
    match managed_by {
        Some(manager) => fs::write(&marker, manager.name())
            .with_context(|| format!("writing {}", marker.display()))?,
        None => {
            let _ = fs::remove_file(&marker);
        }
    }
    for family in [Family::Chromium, Family::Firefox] {
        let file = data.join(manifest_file_name(family));
        let body = serde_json::to_vec_pretty(&manifest_json(family, &exe, extra_ids))?;
        fs::write(&file, body).with_context(|| format!("writing {}", file.display()))?;
    }
    for browser in BROWSERS {
        let manifest = data.join(manifest_file_name(browser.family));
        register(browser, &manifest)?;
        println!("Registered with {}", browser.name);
    }
    // `tabdeputy update` runs the new binary's install and says what's next
    // itself.
    if std::env::var_os(UPDATING).is_none() {
        println!(
            "\nNext: load the extension in each browser (see README), then point your MCP client at\n  {}",
            exe.display()
        );
    }
    Ok(())
}

/// The extension IDs the current install allows beyond tabdeputy's own, as
/// `--extension-id` gave them, read back from its manifests.
pub fn extra_extension_ids() -> Vec<String> {
    let Ok(data) = paths::data_dir() else {
        return Vec::new();
    };
    let mut ids = Vec::new();
    for family in [Family::Chromium, Family::Firefox] {
        let Ok(body) = fs::read(data.join(manifest_file_name(family))) else {
            continue;
        };
        let Ok(manifest) = serde_json::from_slice::<serde_json::Value>(&body) else {
            continue;
        };
        let listed = |key: &str| -> Vec<String> {
            manifest[key].as_array().map_or_else(Vec::new, |a| {
                a.iter()
                    .filter_map(|v| v.as_str())
                    .map(str::to_owned)
                    .collect()
            })
        };
        for origin in listed("allowed_origins") {
            let id = origin
                .trim_start_matches("chrome-extension://")
                .trim_end_matches('/');
            if !CHROMIUM_IDS.contains(&id) {
                ids.push(id.to_owned());
            }
        }
        ids.extend(
            listed("allowed_extensions")
                .into_iter()
                .filter(|id| id != FIREFOX_EXTENSION_ID),
        );
    }
    ids
}

fn manifest_file_name(family: Family) -> &'static str {
    match family {
        Family::Chromium => "host-chromium.json",
        Family::Firefox => "host-firefox.json",
    }
}

#[cfg(windows)]
fn register(browser: &Browser, manifest: &Path) -> Result<()> {
    let key = windows_registry::CURRENT_USER
        .create(format!(r"{}\{HOST_NAME}", browser.registry))
        .with_context(|| format!("creating the {} registry key", browser.name))?;
    key.set_string("", manifest.to_string_lossy())
        .with_context(|| format!("writing the {} registry key", browser.name))
}

#[cfg(not(windows))]
fn register(browser: &Browser, manifest: &Path) -> Result<()> {
    let dir = unix_manifest_dir(browser)?;
    fs::create_dir_all(&dir).with_context(|| format!("creating {}", dir.display()))?;
    let target = dir.join(format!("{HOST_NAME}.json"));
    fs::copy(manifest, &target).with_context(|| format!("writing {}", target.display()))?;
    Ok(())
}

#[cfg(not(windows))]
fn unix_manifest_dir(browser: &Browser) -> Result<PathBuf> {
    let home = PathBuf::from(std::env::var_os("HOME").context("HOME is not set")?);
    Ok(if cfg!(target_os = "macos") {
        home.join("Library/Application Support")
            .join(browser.macos_dir)
    } else {
        home.join(browser.linux_dir)
    })
}

/// Where `browser` is told to find the host manifest, if it is registered.
#[cfg(windows)]
fn registered_manifest(browser: &Browser) -> Option<PathBuf> {
    windows_registry::CURRENT_USER
        .open(format!(r"{}\{HOST_NAME}", browser.registry))
        .and_then(|k| k.get_string(""))
        .ok()
        .map(PathBuf::from)
}

#[cfg(not(windows))]
fn registered_manifest(browser: &Browser) -> Option<PathBuf> {
    let file = unix_manifest_dir(browser)
        .ok()?
        .join(format!("{HOST_NAME}.json"));
    file.exists().then_some(file)
}

/// Removes every registration and the installed copy.
///
/// # Errors
///
/// When a registration exists but cannot be removed.
pub fn uninstall() -> Result<()> {
    for browser in BROWSERS {
        #[cfg(windows)]
        {
            if registered_manifest(browser).is_some() {
                windows_registry::CURRENT_USER
                    .remove_tree(format!(r"{}\{HOST_NAME}", browser.registry))
                    .with_context(|| format!("removing the {} registration", browser.name))?;
                println!("Unregistered from {}", browser.name);
            }
        }
        #[cfg(not(windows))]
        if let Some(file) = registered_manifest(browser) {
            fs::remove_file(&file).with_context(|| format!("removing {}", file.display()))?;
            println!("Unregistered from {}", browser.name);
        }
    }
    let data = paths::data_dir()?;
    for name in [
        manifest_file_name(Family::Chromium),
        manifest_file_name(Family::Firefox),
    ] {
        let _ = fs::remove_file(data.join(name));
    }
    let exe = installed_exe()?;
    if fs::remove_file(&exe).is_ok() {
        println!("Removed {}", exe.display());
    }
    let _ = fs::remove_file(exe.with_extension("old"));
    let _ = fs::remove_file(data.join(MANAGED_BY_FILE));
    Ok(())
}

/// Reports the installation and running hosts without changing anything.
/// Returns whether everything needed was found.
///
/// # Errors
///
/// Only for failures to work out the data directory.
pub async fn doctor() -> Result<bool> {
    let mut ok = true;
    println!("tabdeputy {}", env!("TABDEPUTY_VERSION"));
    let exe = installed_exe()?;
    if exe.exists() {
        println!("[ok]   installed binary: {}", exe.display());
        // After a package manager's upgrade, until `tabdeputy install` runs.
        if let Ok(current) = std::env::current_exe()
            && fs::canonicalize(&current).ok() != fs::canonicalize(&exe).ok()
            && fs::read(&current).ok() != fs::read(&exe).ok()
        {
            println!(
                "[warn] browsers use {}, not this copy ({}): run `tabdeputy install` to use this one",
                exe.display(),
                current.display()
            );
        }
    } else {
        ok = false;
        println!(
            "[fail] no installed binary at {}: run `tabdeputy install`",
            exe.display()
        );
    }
    let mut any = false;
    for browser in BROWSERS {
        match registered_manifest(browser) {
            Some(manifest) => match check_manifest(&manifest) {
                Ok(()) => {
                    any = true;
                    println!("[ok]   {}: {}", browser.name, manifest.display());
                }
                Err(e) => {
                    ok = false;
                    println!("[fail] {}: {e:#}", browser.name);
                }
            },
            None => println!("[--]   {}: not registered", browser.name),
        }
    }
    if !any {
        ok = false;
        println!("[fail] no browser has the native host registered: run `tabdeputy install`");
    }
    // A Snap browser can't start native hosts. When a non-Snap build is
    // installed beside it (Mozilla's deb or tarball), that one works, so the
    // Snap is only mentioned.
    #[cfg(target_os = "linux")]
    for (what, path, others) in [
        (
            "Snap Firefox",
            "/snap/bin/firefox",
            &["/usr/lib/firefox/firefox", "/opt/firefox/firefox"][..],
        ),
        ("Snap Chromium", "/snap/bin/chromium", &[][..]),
    ] {
        if !Path::new(path).exists() {
            continue;
        }
        match others.iter().find(|p| Path::new(p).exists()) {
            Some(other) => println!(
                "[--]   {what} is installed too; it can't start native hosts, so use the one \
                 at {other}"
            ),
            None => println!(
                "[warn] {what} found: Snap browsers may not start native hosts; a .deb or \
                 vendor build works"
            ),
        }
    }

    let hosts_dir = paths::hosts_dir()?;
    let mut running = 0;
    for entry in fs::read_dir(&hosts_dir)?.filter_map(Result::ok) {
        let Ok(bytes) = fs::read(entry.path()) else {
            continue;
        };
        let Ok(record) = serde_json::from_slice::<crate::host::HostRecord>(&bytes) else {
            continue;
        };
        if ipc::connect(&record.endpoint).await.is_ok() {
            running += 1;
            println!(
                "[ok]   connected browser {}: {} {}, extension {}",
                record.handle, record.browser, record.browser_version, record.extension_version
            );
        } else {
            println!(
                "[warn] stale record for host {} ({}); a server will remove it",
                record.pid, record.handle
            );
        }
    }
    if running == 0 {
        println!(
            "[warn] no browser is connected: is the extension loaded and enabled? It retries \
             every 30 s"
        );
    }
    Ok(ok)
}

fn check_manifest(manifest: &Path) -> Result<()> {
    let body: serde_json::Value = serde_json::from_slice(
        &fs::read(manifest).with_context(|| format!("reading {}", manifest.display()))?,
    )
    .with_context(|| format!("parsing {}", manifest.display()))?;
    let exe = body["path"]
        .as_str()
        .with_context(|| format!("{} names no executable", manifest.display()))?;
    anyhow::ensure!(
        Path::new(exe).exists(),
        "{} points at {exe}, which does not exist",
        manifest.display()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_winget_package_is_recognised_by_its_folder() {
        let winget = r"C:\Users\me\AppData\Local\Microsoft\WinGet\Packages\Zomp.tabdeputy_Microsoft.Winget.Source_8wekyb3d8bbwe\tabdeputy-0.2.25-x86_64-pc-windows-msvc\tabdeputy.exe";
        assert_eq!(
            PackageManager::holding(Path::new(winget)),
            Some(PackageManager::Winget)
        );
        for other in [
            r"C:\Users\me\Downloads\tabdeputy-0.2.25-x86_64-pc-windows-msvc\tabdeputy.exe",
            r"C:\Users\me\scoop\apps\tabdeputy\current\tabdeputy.exe",
        ] {
            assert_eq!(PackageManager::holding(Path::new(other)), None);
        }
    }

    #[test]
    fn the_recorded_package_manager_reads_back() {
        for manager in PackageManager::ALL {
            assert_eq!(
                PackageManager::parse(&format!("{}\n", manager.name())),
                Some(manager)
            );
        }
        assert_eq!(PackageManager::parse(""), None);
        assert_eq!(PackageManager::parse("brew"), None);
    }

    #[test]
    fn manifests_allow_the_right_extensions() {
        let exe = Path::new("/opt/tabdeputy");
        let extra = vec![
            "abcdefghijklmnopabcdefghijklmnop".to_owned(),
            "x@y".to_owned(),
        ];
        let chromium = manifest_json(Family::Chromium, exe, &extra);
        assert_eq!(
            chromium["allowed_origins"],
            json!([
                format!("chrome-extension://{CHROMIUM_EXTENSION_ID}/"),
                format!("chrome-extension://{CHROME_WEB_STORE_ID}/"),
                "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
            ])
        );
        assert!(chromium.get("allowed_extensions").is_none());
        let firefox = manifest_json(Family::Firefox, exe, &extra);
        assert_eq!(
            firefox["allowed_extensions"],
            json!([FIREFOX_EXTENSION_ID, "x@y"])
        );
    }
}
