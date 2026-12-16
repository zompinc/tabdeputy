//! Where tabdeputy keeps its files.
//!
//! - The data directory holds the installed copy of the binary, the native
//!   host manifests and the table of profile handles.
//! - The runtime directory holds one record per running native host, which
//!   servers read to find them. It is private to the user.

use std::{
    collections::BTreeMap,
    env, fs,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result};

/// The data directory the tabdeputy Android app chose, which has no home
/// directory or environment to find it from.
#[cfg(target_os = "android")]
static DATA_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// Sets the data directory for the rest of the process. Only the first call
/// counts.
#[cfg(target_os = "android")]
pub fn set_data_dir(dir: PathBuf) {
    let _ = DATA_DIR.set(dir);
}

/// The per-user data directory: `%LOCALAPPDATA%\tabdeputy`,
/// `~/Library/Application Support/tabdeputy` or `$XDG_DATA_HOME/tabdeputy`.
///
/// # Errors
///
/// When the environment does not say where the user's home is.
pub fn data_dir() -> Result<PathBuf> {
    #[cfg(target_os = "android")]
    if let Some(dir) = DATA_DIR.get() {
        return Ok(dir.clone());
    }
    if let Ok(dir) = env::var("TABDEPUTY_DATA_DIR") {
        return Ok(PathBuf::from(dir));
    }
    let base = if cfg!(windows) {
        PathBuf::from(env::var("LOCALAPPDATA").context("LOCALAPPDATA is not set")?)
    } else if cfg!(target_os = "macos") {
        home()?.join("Library/Application Support")
    } else {
        env::var("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|_| home().map(|h| h.join(".local/share")))?
    };
    Ok(base.join("tabdeputy"))
}

/// The directory of host records, created private to the user if missing.
///
/// # Errors
///
/// When the directory cannot be found or created.
pub fn hosts_dir() -> Result<PathBuf> {
    let dir = runtime_dir()?.join("hosts");
    create_private_dir(&dir)?;
    Ok(dir)
}

/// The file every server locks while it drives the real pointer and keyboard,
/// in the runtime directory, which is created private to the user if missing.
///
/// # Errors
///
/// When the directory cannot be found or created.
pub fn native_input_lock() -> Result<PathBuf> {
    let dir = runtime_dir()?;
    create_private_dir(&dir)?;
    Ok(dir.join("native-input.lock"))
}

/// The directories tabdeputy keeps its secrets in: the data directory (the MCP
/// token, the pairing code, the installed host) and the runtime directory
/// (host records). A file in them is never sent to a page.
///
/// # Errors
///
/// When the environment does not say where they are.
pub fn private_dirs() -> Result<Vec<PathBuf>> {
    let mut dirs = vec![data_dir()?];
    let runtime = runtime_dir()?;
    if !runtime.starts_with(&dirs[0]) {
        dirs.push(runtime);
    }
    Ok(dirs)
}

fn runtime_dir() -> Result<PathBuf> {
    if cfg!(target_os = "linux")
        && let Ok(dir) = env::var("XDG_RUNTIME_DIR")
        && env::var_os("TABDEPUTY_DATA_DIR").is_none()
    {
        return Ok(PathBuf::from(dir).join("tabdeputy"));
    }
    Ok(data_dir()?.join("run"))
}

fn home() -> Result<PathBuf> {
    env::var_os("HOME")
        .map(PathBuf::from)
        .context("HOME is not set")
}

/// Creates `dir` and its parents. On Unix the leaf is made `0700`, so sockets
/// in it are reachable only by this user whatever their own mode.
///
/// # Errors
///
/// When a directory cannot be created or its mode set.
pub fn create_private_dir(dir: &Path) -> Result<()> {
    fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .with_context(|| format!("making {} private", dir.display()))?;
    }
    Ok(())
}

/// The short, stable handle for a browser profile, such as `b2`, allocated
/// the first time the profile's extension connects and kept in
/// `profiles.json` in the data directory.
///
/// Two hosts starting at the same moment could both allocate; the later write
/// wins and the earlier host keeps a number nothing else will reuse until the
/// table is next read, which is harmless.
///
/// # Errors
///
/// When the table cannot be read or written.
pub fn profile_handle(profile_id: &str) -> Result<String> {
    profile_handle_in(&data_dir()?, profile_id)
}

fn profile_handle_in(dir: &Path, profile_id: &str) -> Result<String> {
    create_private_dir(dir)?;
    let file = dir.join("profiles.json");
    let mut table: BTreeMap<String, u32> = match fs::read(&file) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).with_context(|| format!("reading {}", file.display()))?
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
        Err(e) => return Err(e).with_context(|| format!("reading {}", file.display())),
    };
    let number = if let Some(&n) = table.get(profile_id) {
        n
    } else {
        let n = table.values().max().map_or(1, |m| m + 1);
        table.insert(profile_id.to_owned(), n);
        write_atomically(&file, &serde_json::to_vec_pretty(&table)?)?;
        n
    };
    Ok(format!("b{number}"))
}

/// Writes `bytes` to a temporary file beside `path`, then renames it over
/// `path`, so a reader never sees half a file.
///
/// # Errors
///
/// When either step fails.
pub fn write_atomically(path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    fs::write(&tmp, bytes).with_context(|| format!("writing {}", tmp.display()))?;
    fs::rename(&tmp, path).with_context(|| format!("replacing {}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_are_stable_and_distinct() {
        let dir = env::temp_dir().join(format!("tabdeputy-test-{}", std::process::id()));
        let a = profile_handle_in(&dir, "profile-a").unwrap();
        let b = profile_handle_in(&dir, "profile-b").unwrap();
        assert_eq!(a, "b1");
        assert_eq!(b, "b2");
        assert_eq!(profile_handle_in(&dir, "profile-a").unwrap(), "b1");
        fs::remove_dir_all(dir).unwrap();
    }
}
