//! Where a screenshot or recording is saved, and saving it. Ported from
//! `MCPSafari`'s `filePath` rules: `~` expanded, the name must end in `.png`
//! (`.gif` for a recording), and an existing file is replaced only when it is
//! itself that kind of image, so a mistyped path can't overwrite a document.

use std::{
    env, fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, bail};
use base64::Engine;

use super::args::{Args, InputError, optional_string};
use crate::paths::create_private_dir;

const PNG_MAGIC: &[u8] = b"\x89PNG\r\n\x1a\n";
const GIF_MAGIC: &[u8] = b"GIF8";

/// A kind of image a tool saves.
#[derive(Clone, Copy)]
pub enum Image {
    /// A `screenshot`.
    Png,
    /// A `record_gif` recording.
    Gif,
}

impl Image {
    fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Gif => "gif",
        }
    }

    fn magic(self) -> &'static [u8] {
        match self {
            Self::Png => PNG_MAGIC,
            Self::Gif => GIF_MAGIC,
        }
    }

    fn default_stem(self) -> &'static str {
        match self {
            Self::Png => "screenshot",
            Self::Gif => "recording",
        }
    }
}

/// Why `filePath` is refused over MCP over HTTP: the agent is on another
/// computer, so it would name a file on the browser's device, where a
/// screenshot could replace the user's own pictures or, on Windows, a
/// `\\server\share` path would send the user's network login to that server.
pub const SAVE_PATH_OVER_HTTP: &str = "This tabdeputy serves MCP over HTTP, so filePath would name a \
     file on the browser's device, not on yours. Leave it out: the image comes back in the result.";

/// Refuses `filePath` when the agent is on another computer (`local_files`
/// off), where images come back in the result instead of being saved.
///
/// # Errors
///
/// `filePath` given over MCP over HTTP.
pub fn refuse_remote_path(args: &Args, local_files: bool) -> Result<(), InputError> {
    if !local_files && args.contains_key("filePath") {
        return Err(InputError::new(SAVE_PATH_OVER_HTTP));
    }
    Ok(())
}

/// The file an image goes to: `filePath`, or a new file in the temp
/// directory's `tabdeputy-screenshots` folder.
///
/// # Errors
///
/// A `filePath` that isn't a string, doesn't end in the image's extension,
/// or names an existing file that isn't that kind of image.
pub fn destination(args: &Args, kind: Image) -> Result<PathBuf, InputError> {
    let ext = kind.extension();
    let Some(requested) = optional_string("filePath", args)? else {
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis());
        return Ok(env::temp_dir()
            .join("tabdeputy-screenshots")
            .join(format!("{}-{millis}.{ext}", kind.default_stem())));
    };
    let path = expand_home(requested);
    if !path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case(ext))
    {
        return Err(InputError::new(format!("filePath must end in .{ext}")));
    }
    if path.exists() && !fs::read(&path).is_ok_and(|b| b.starts_with(kind.magic())) {
        return Err(InputError::new(format!(
            "{} exists and isn't a {}, so it wasn't replaced",
            path.display(),
            ext.to_uppercase()
        )));
    }
    Ok(path)
}

/// The extension's base64 PNG, decoded.
///
/// # Errors
///
/// When the data isn't a base64 PNG.
pub fn decode_png(base64_png: &str) -> Result<Vec<u8>> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_png)
        .context("the image isn't base64")?;
    if !bytes.starts_with(PNG_MAGIC) {
        bail!("the image isn't a PNG");
    }
    Ok(bytes)
}

/// Decodes the extension's base64 PNG and writes it to `path`.
///
/// # Errors
///
/// When the data isn't a base64 PNG, or the file can't be written.
pub fn save(path: &Path, base64_png: &str) -> Result<()> {
    write(path, &decode_png(base64_png)?)
}

/// Writes `bytes` to `path`, making its folder; tabdeputy's own folder is
/// private to the user.
///
/// # Errors
///
/// When the folder or file can't be written.
pub fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
        if dir.ends_with("tabdeputy-screenshots") {
            create_private_dir(dir)?;
        } else {
            fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
        }
    }
    fs::write(path, bytes).with_context(|| format!("writing {}", path.display()))
}

fn expand_home(path: &str) -> PathBuf {
    let home = || env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
    match path.strip_prefix("~") {
        Some(rest) if rest.is_empty() || rest.starts_with(['/', '\\']) => home().map_or_else(
            || PathBuf::from(path),
            |h| PathBuf::from(h).join(rest.trim_start_matches(['/', '\\'])),
        ),
        _ => PathBuf::from(path),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn args(v: &serde_json::Value) -> Args {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn only_png_paths_and_only_over_pngs() {
        let dir = env::temp_dir().join(format!("tabdeputy-screenshot-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let doc = dir.join("notes.png");
        fs::write(&doc, b"not a png").unwrap();
        let png = dir.join("old.png");
        fs::write(&png, PNG_MAGIC).unwrap();

        let png_at = |v| destination(&args(&v), Image::Png);
        assert!(png_at(json!({"filePath": dir.join("a.txt")})).is_err());
        assert!(png_at(json!({"filePath": doc})).is_err());
        assert_eq!(png_at(json!({"filePath": png})).unwrap(), png);
        assert!(png_at(json!({})).unwrap().starts_with(env::temp_dir()));
        // A recording may only replace a GIF.
        let gif_at = |v| destination(&args(&v), Image::Gif);
        assert!(gif_at(json!({"filePath": png})).is_err());
        assert!(gif_at(json!({"filePath": dir.join("a.png.gif")})).is_ok());
        assert!(
            gif_at(json!({}))
                .unwrap()
                .extension()
                .is_some_and(|e| e == "gif")
        );

        let encoded = base64::engine::general_purpose::STANDARD.encode(PNG_MAGIC);
        save(&dir.join("new.png"), &encoded).unwrap();
        assert!(save(&dir.join("bad.png"), "aGVsbG8=").is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
