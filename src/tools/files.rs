//! The files `upload_file` and `drop_file` hand a page. Ported from
//! `MCPSafari`'s `FileAttachment.swift` and its `handleFileAction`.
//!
//! A call names files on this computer (`filePath`, `filePaths`) or carries
//! them itself (`files`, in base64). Every file is checked before the page is
//! asked for anything. Then the content script of the frame holding the target
//! opens a transfer (`stage_files`), each `file_chunk` adds to it, and the
//! action builds the files from what arrived. A message to the browser is
//! capped at 1 MiB, so the files travel a chunk at a time, and they wait in
//! the content script's isolated world, where the page can't see them.

use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    time::SystemTime,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use rmcp::model::CallToolResult;
use serde_json::{Value, json};

use crate::{bridge::ToolError, paths};

use super::{
    CallCtx, Tools,
    args::{Args, InputError, optional_string, present},
    params::{self, Params},
    pinned,
    result::input_failure,
};

/// The tools that send files.
pub const FILE_TOOLS: [&str; 2] = ["upload_file", "drop_file"];
/// Most files in one call.
pub const MAX_FILES: usize = 10;
/// Most bytes one call sends by path. The page holds what it is given in
/// memory until it uploads it.
pub const MAX_TOTAL_BYTES: u64 = 512 * 1024 * 1024;
/// Most bytes one call carries in `files`. They arrive inside the call
/// itself, so they are all in memory at once.
pub const MAX_INLINE_BYTES: usize = 32 * 1024 * 1024;
/// The bytes one `file_chunk` carries: about 700 KB as base64, under the
/// 1 MiB a message to the browser may be.
pub const CHUNK_BYTES: usize = 512 * 1024;

/// The arguments that say which files; the server reads them, so they are
/// not forwarded.
const FILE_KEYS: [&str; 4] = ["filePath", "filePaths", "files", "mimeType"];

/// Why a path is refused over MCP over HTTP.
const PATHS_OVER_HTTP: &str = "This tabdeputy serves MCP over HTTP, so a path would name a file on \
     the browser's device, not on yours. Send the file's contents instead: files, a list of \
     {name, data} with data in base64.";

/// Which files a call asked for, before any is read.
enum Request<'a> {
    Paths(Vec<&'a str>),
    Inline(Vec<InlineSpec<'a>>),
}

struct InlineSpec<'a> {
    name: &'a str,
    data: &'a str,
    mime: Option<&'a str>,
}

/// Checks which files a call names, without reading any: for the preflight
/// every call and every `run_steps` step goes through.
///
/// # Errors
///
/// The first thing wrong with the file arguments.
pub fn check(args: &Args) -> Result<(), InputError> {
    optional_string("mimeType", args)?;
    request(args).map(|_| ())
}

fn request(args: &Args) -> Result<Request<'_>, InputError> {
    let mut paths = Vec::new();
    if let Some(path) = optional_string("filePath", args)? {
        paths.push(path);
    }
    if let Some(list) = present("filePaths", args) {
        let list = list
            .as_array()
            .ok_or_else(|| InputError::new("filePaths must be an array of strings"))?;
        for item in list {
            paths.push(
                item.as_str()
                    .ok_or_else(|| InputError::new("filePaths must be an array of strings"))?,
            );
        }
    }
    let inline = present("files", args).map(inline_specs).transpose()?;
    let request = match (paths.is_empty(), inline) {
        (true, None) => {
            return Err(InputError::new(
                "Provide filePath or filePaths, or the files themselves in files",
            ));
        }
        (false, Some(_)) => {
            return Err(InputError::new(
                "Give the files by path (filePath, filePaths) or by content (files), not both",
            ));
        }
        (false, None) => {
            if paths.iter().any(|p| p.trim().is_empty()) {
                return Err(InputError::new("File path must not be empty"));
            }
            Request::Paths(paths)
        }
        (true, Some(specs)) => Request::Inline(specs),
    };
    let count = match &request {
        Request::Paths(p) => p.len(),
        Request::Inline(s) => s.len(),
    };
    if count == 0 {
        return Err(InputError::new("files must name at least one file"));
    }
    if count > MAX_FILES {
        return Err(InputError(format!(
            "Too many files: {count}. Maximum is {MAX_FILES} per call."
        )));
    }
    Ok(request)
}

fn inline_specs(value: &Value) -> Result<Vec<InlineSpec<'_>>, InputError> {
    let items = value
        .as_array()
        .ok_or_else(|| InputError::new("files must be an array of objects"))?;
    items
        .iter()
        .enumerate()
        .map(|(i, item)| {
            let fields = item
                .as_object()
                .ok_or_else(|| InputError(format!("files[{i}] must be an object")))?;
            if let Some(key) = fields
                .keys()
                .find(|k| !["name", "data", "mimeType"].contains(&k.as_str()))
            {
                return Err(InputError(format!(
                    "files[{i}] does not take \"{key}\". It takes name, data and mimeType."
                )));
            }
            let name = fields
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| InputError(format!("files[{i}].name must be a string")))?;
            if let Err(why) = check_name(name) {
                return Err(InputError(format!("files[{i}].name {why}")));
            }
            let data = fields.get("data").and_then(Value::as_str).ok_or_else(|| {
                InputError(format!(
                    "files[{i}].data must be a string: the file's contents in base64"
                ))
            })?;
            let mime = match fields.get("mimeType") {
                None | Some(Value::Null) => None,
                Some(Value::String(m)) => Some(m.as_str()),
                Some(_) => {
                    return Err(InputError(format!("files[{i}].mimeType must be a string")));
                }
            };
            Ok(InlineSpec { name, data, mime })
        })
        .collect()
}

/// A name the page gets as the file's name: never a path.
fn check_name(name: &str) -> Result<(), &'static str> {
    if name.is_empty() || name == "." || name == ".." {
        return Err("must be a file name");
    }
    if name.contains(['/', '\\', '\0']) {
        return Err("must be a file name, not a path");
    }
    Ok(())
}

/// One file, checked and ready to be read a chunk at a time.
#[derive(Debug)]
pub struct Attachment {
    name: String,
    mime: String,
    size: u64,
    /// Bytes read so far.
    read: u64,
    body: Body,
}

#[derive(Debug)]
enum Body {
    /// Kept open from the checks to the last chunk, so every chunk comes from
    /// the file that was checked, even if the path is replaced meanwhile.
    Disk {
        file: File,
        /// As of opening, so a file rewritten in place while it is sent is
        /// caught even when its size stays the same.
        modified: Option<SystemTime>,
    },
    Memory(Vec<u8>),
}

impl Attachment {
    /// What the content script is told to expect.
    fn spec(&self) -> Value {
        json!({"name": self.name, "type": self.mime, "size": self.size})
    }

    /// The next chunk, or nothing once the whole file is read. A file on disk
    /// that ends sooner than the size it had when opened has changed, and is
    /// refused rather than sent short.
    fn next_chunk(&mut self) -> Result<Vec<u8>, InputError> {
        let left = self.size - self.read;
        let len = usize::try_from(left.min(CHUNK_BYTES as u64)).unwrap_or(CHUNK_BYTES);
        if len == 0 {
            return Ok(Vec::new());
        }
        let chunk = match &mut self.body {
            Body::Memory(bytes) => {
                let start = usize::try_from(self.read).unwrap_or(usize::MAX);
                bytes[start..start + len].to_vec()
            }
            Body::Disk { file, .. } => {
                let mut buf = vec![0; len];
                match fill(file, &mut buf) {
                    Ok(true) => buf,
                    Ok(false) => return Err(changed(&self.name)),
                    Err(e) => {
                        return Err(InputError(format!("Cannot read {}: {e}", self.name)));
                    }
                }
            }
        };
        self.read += len as u64;
        Ok(chunk)
    }

    /// Called once every chunk is read. A file that grew, shrank or was
    /// rewritten while it was sent would reach the page as a mix of two
    /// versions, so it is refused instead.
    fn confirm_unchanged(&mut self) -> Result<(), InputError> {
        let Self {
            name, size, body, ..
        } = self;
        let Body::Disk { file, modified } = body else {
            return Ok(());
        };
        let meta = file.metadata().map_err(|_| changed(name))?;
        if meta.len() != *size || meta.modified().ok() != *modified {
            return Err(changed(name));
        }
        let mut extra = [0u8; 1];
        match file.read(&mut extra) {
            Ok(0) => Ok(()),
            _ => Err(changed(name)),
        }
    }
}

/// Fills `buf` from `file`. False if the file ended first.
fn fill(file: &mut File, buf: &mut [u8]) -> io::Result<bool> {
    let mut filled = 0;
    while filled < buf.len() {
        match file.read(&mut buf[filled..]) {
            Ok(0) => return Ok(false),
            Ok(n) => filled += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(true)
}

fn changed(name: &str) -> InputError {
    InputError(format!(
        "{name} changed while it was being sent. Try again once nothing is writing to it."
    ))
}

fn over_limit() -> InputError {
    InputError(format!(
        "Files exceed the {} MB total limit for one call",
        MAX_TOTAL_BYTES / (1024 * 1024)
    ))
}

/// Opens and checks every file a call names, before any is sent. Paths are
/// read only when the server runs over stdio (`local_files`): over HTTP the
/// agent is on another computer, and a path would name a file here.
///
/// # Errors
///
/// The first file that is missing, unreadable, not a regular file, in
/// tabdeputy's own directories or over the limit.
pub fn open(args: &Args, local_files: bool) -> Result<Vec<Attachment>, InputError> {
    let mime = optional_string("mimeType", args)?;
    match request(args)? {
        Request::Paths(paths) => {
            if !local_files {
                return Err(InputError::new(PATHS_OVER_HTTP));
            }
            let private = private_roots();
            let mut total: u64 = 0;
            paths
                .into_iter()
                .map(|path| {
                    let file = open_path(path, mime, &private)?;
                    total = total
                        .checked_add(file.size)
                        .filter(|t| *t <= MAX_TOTAL_BYTES)
                        .ok_or_else(over_limit)?;
                    Ok(file)
                })
                .collect()
        }
        Request::Inline(specs) => {
            // Checked on the encoded length first, so nothing far too big is
            // decoded.
            let encoded: usize = specs.iter().map(|s| s.data.len() / 4 * 3).sum();
            if encoded > MAX_INLINE_BYTES + 3 * specs.len() {
                return Err(inline_over_limit());
            }
            let mut total = 0;
            specs
                .into_iter()
                .map(|spec| {
                    let bytes = STANDARD.decode(spec.data.trim()).map_err(|_| {
                        InputError(format!("The data of {} is not valid base64", spec.name))
                    })?;
                    total += bytes.len();
                    if total > MAX_INLINE_BYTES {
                        return Err(inline_over_limit());
                    }
                    Ok(Attachment {
                        name: spec.name.to_owned(),
                        mime: mime_type(spec.name, spec.mime.or(mime)),
                        size: bytes.len() as u64,
                        read: 0,
                        body: Body::Memory(bytes),
                    })
                })
                .collect()
        }
    }
}

fn inline_over_limit() -> InputError {
    InputError(format!(
        "Files given by content exceed the {} MB limit for one call; give larger files by path",
        MAX_INLINE_BYTES / (1024 * 1024)
    ))
}

fn open_path(raw: &str, mime: Option<&str>, private: &[PathBuf]) -> Result<Attachment, InputError> {
    let path = expand_home(raw.trim());
    let cannot = |e: io::Error| InputError(format!("Cannot open file {}: {e}", path.display()));
    // Resolved first, so a link into tabdeputy's directories is refused as
    // the file it leads to.
    let resolved = fs::canonicalize(&path).map_err(cannot)?;
    if private.iter().any(|root| inside(&resolved, root)) {
        return Err(InputError(format!(
            "Refusing to read {}: tabdeputy keeps its token and pairing code there",
            path.display()
        )));
    }
    // Asked before opening: opening a FIFO would wait for a writer.
    if !fs::metadata(&resolved).map_err(cannot)?.is_file() {
        return Err(InputError(format!(
            "{} is not a regular file",
            path.display()
        )));
    }
    let file = File::open(&resolved).map_err(cannot)?;
    let meta = file.metadata().map_err(cannot)?;
    if !meta.is_file() {
        return Err(InputError(format!(
            "{} is not a regular file",
            path.display()
        )));
    }
    let name = path
        .file_name()
        .map_or_else(|| "file".to_owned(), |n| n.to_string_lossy().into_owned());
    Ok(Attachment {
        mime: mime_type(&name, mime),
        name,
        size: meta.len(),
        read: 0,
        body: Body::Disk {
            file,
            modified: meta.modified().ok(),
        },
    })
}

/// `~` and `~/...` in the user's home.
fn expand_home(path: &str) -> PathBuf {
    let rest = if path == "~" {
        Some("")
    } else {
        path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\"))
    };
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
    match (rest, home) {
        (Some(rest), Some(home)) => PathBuf::from(home).join(rest),
        _ => PathBuf::from(path),
    }
}

/// tabdeputy's own directories, resolved like the paths they are compared with.
fn private_roots() -> Vec<PathBuf> {
    paths::private_dirs()
        .unwrap_or_default()
        .into_iter()
        .map(|dir| fs::canonicalize(&dir).unwrap_or(dir))
        .collect()
}

/// Whether `path` is `root` or inside it. Case is ignored where the file
/// system usually ignores it.
fn inside(path: &Path, root: &Path) -> bool {
    if cfg!(any(windows, target_os = "macos")) {
        let fold = |p: &Path| PathBuf::from(p.to_string_lossy().to_lowercase());
        fold(path).starts_with(fold(root))
    } else {
        path.starts_with(root)
    }
}

fn mime_type(name: &str, chosen: Option<&str>) -> String {
    chosen.map_or_else(
        || {
            mime_guess::from_path(name)
                .first_raw()
                .unwrap_or("application/octet-stream")
                .to_owned()
        },
        ToOwned::to_owned,
    )
}

/// `args` without the file arguments, which the server has read.
fn without_file_keys(args: &Args) -> Args {
    let mut args = args.clone();
    for key in FILE_KEYS {
        args.remove(key);
    }
    args
}

/// The transfer `stage_files` opened: its id and the frame holding it.
fn transfer_of(data: Option<&Value>) -> Option<Value> {
    let reply = match data? {
        Value::String(s) => serde_json::from_str(s).ok()?,
        other => other.clone(),
    };
    let id = reply.get("transferId")?.as_str()?;
    let frame = reply.get("frameId")?.as_u64()?;
    Some(json!({"id": id, "frameId": frame}))
}

impl Tools {
    /// `upload_file` or `drop_file`: every file checked, staged in the frame
    /// holding the target, sent a chunk at a time, then the action, with the
    /// post-action steps of any interaction.
    pub(super) async fn file_action(
        &self,
        ctx: &CallCtx,
        tool: &str,
        args: &Args,
    ) -> Result<CallToolResult, ToolError> {
        let mut files = open(args, self.local_files).map_err(|e| input_failure(&e))?;
        let args = without_file_keys(args);
        let mut stage = params::interaction_params(&args);
        stage.insert("intent".into(), json!(tool));
        stage.insert(
            "files".into(),
            Value::Array(files.iter().map(Attachment::spec).collect()),
        );
        let staged = self.send(ctx, "stage_files", &args, stage, None).await?;
        let transfer = transfer_of(staged.reply.data.as_ref()).ok_or_else(|| {
            ToolError::new(
                "extension_error",
                "The browser extension did not say where it is keeping the files.",
                "inspect_error",
            )
        })?;
        // Every chunk, and the action, go to the tab the target was found in.
        let args = pinned(&args, staged.tab);
        if let Err(e) = self.send_chunks(ctx, &args, &transfer, &mut files).await {
            self.discard(ctx, &args, &transfer).await;
            return Err(e);
        }
        let extra = Params::from_iter([("transfer".to_owned(), transfer.clone())]);
        let result = self.interaction(ctx, tool, &args, extra).await;
        // The action takes the files whether it succeeds or not; this lets go
        // of them if it never reached the content script.
        if result.is_error == Some(true) {
            self.discard(ctx, &args, &transfer).await;
        }
        Ok(result)
    }

    async fn send_chunks(
        &self,
        ctx: &CallCtx,
        args: &Args,
        transfer: &Value,
        files: &mut [Attachment],
    ) -> Result<(), ToolError> {
        for (index, file) in files.iter_mut().enumerate() {
            loop {
                let offset = file.read;
                let bytes = file.next_chunk().map_err(|e| input_failure(&e))?;
                if bytes.is_empty() {
                    break;
                }
                let chunk = Params::from_iter([
                    ("transfer".to_owned(), transfer.clone()),
                    ("file".to_owned(), json!(index)),
                    ("offset".to_owned(), json!(offset)),
                    ("data".to_owned(), json!(STANDARD.encode(&bytes))),
                ]);
                self.send(ctx, "file_chunk", args, chunk, None).await?;
            }
            // Before the page is handed anything, so a file that changed while
            // it was read is let go rather than delivered.
            file.confirm_unchanged().map_err(|e| input_failure(&e))?;
        }
        Ok(())
    }

    /// Best effort: the content script also lets go of a transfer nothing has
    /// added to for a minute, and a page that navigated has dropped it.
    async fn discard(&self, ctx: &CallCtx, args: &Args, transfer: &Value) {
        let params = Params::from_iter([("transfer".to_owned(), transfer.clone())]);
        let _ = self.send(ctx, "discard_files", args, params, None).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(v: &Value) -> Args {
        v.as_object().unwrap().clone()
    }

    fn scratch(name: &str, bytes: &[u8]) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("tabdeputy-files-{}-{name}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        fs::write(&path, bytes).unwrap();
        path
    }

    fn read_all(file: &mut Attachment) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            let chunk = file.next_chunk().unwrap();
            if chunk.is_empty() {
                return out;
            }
            out.extend(chunk);
        }
    }

    #[test]
    fn the_arguments_name_files_one_way() {
        assert!(check(&args(&json!({"filePath": "a.txt"}))).is_ok());
        assert!(check(&args(&json!({"filePaths": ["a.txt", "b.txt"]}))).is_ok());
        assert!(
            check(&args(
                &json!({"files": [{"name": "a.txt", "data": "aGk="}]})
            ))
            .is_ok()
        );
        let none = check(&Args::new()).unwrap_err();
        assert!(none.0.contains("Provide filePath"), "{none:?}");
        let both = check(&args(&json!({
            "filePath": "a.txt", "files": [{"name": "b.txt", "data": ""}],
        })))
        .unwrap_err();
        assert!(both.0.contains("not both"), "{both:?}");
        let many: Vec<String> = (0..=MAX_FILES).map(|i| format!("{i}.txt")).collect();
        let too_many = check(&args(&json!({"filePaths": many}))).unwrap_err();
        assert!(too_many.0.contains("Too many files"), "{too_many:?}");
        assert!(check(&args(&json!({"filePath": "  "}))).is_err());
    }

    #[test]
    fn a_file_given_by_content_is_named_not_placed() {
        for name in ["../a.txt", "dir/a.txt", "dir\\a.txt", "", ".."] {
            let e = check(&args(&json!({"files": [{"name": name, "data": ""}]}))).unwrap_err();
            assert!(e.0.starts_with("files[0].name"), "{name}: {e:?}");
        }
        let extra = check(&args(
            &json!({"files": [{"name": "a", "data": "", "path": "/x"}]}),
        ))
        .unwrap_err();
        assert!(extra.0.contains("\"path\""), "{extra:?}");
    }

    #[test]
    fn content_is_decoded_and_typed() {
        let mut files = open(
            &args(&json!({"files": [
                {"name": "hello.txt", "data": STANDARD.encode(b"hello")},
                {"name": "data.bin", "data": "", "mimeType": "image/png"},
            ]})),
            false,
        )
        .unwrap();
        assert_eq!(
            files[0].spec(),
            json!({"name": "hello.txt", "type": "text/plain", "size": 5})
        );
        assert_eq!(
            files[1].spec(),
            json!({"name": "data.bin", "type": "image/png", "size": 0})
        );
        assert_eq!(read_all(&mut files[0]), b"hello");
        assert_eq!(read_all(&mut files[1]), Vec::<u8>::new());
        let bad = open(
            &args(&json!({"files": [{"name": "a", "data": "not base64!"}]})),
            false,
        );
        assert!(bad.unwrap_err().0.contains("not valid base64"));
    }

    #[test]
    fn content_over_the_limit_is_refused_before_decoding() {
        let data = "A".repeat((MAX_INLINE_BYTES / 3 + 2) * 4);
        let e = open(
            &args(&json!({"files": [{"name": "big", "data": data}]})),
            false,
        );
        assert!(e.unwrap_err().0.contains("limit"));
    }

    #[test]
    fn a_path_over_http_is_refused() {
        let path = scratch("http.txt", b"x");
        let e = open(&args(&json!({"filePath": path})), false).unwrap_err();
        assert_eq!(e.0, PATHS_OVER_HTTP);
    }

    #[test]
    fn a_file_on_disk_is_read_in_chunks() {
        let bytes: Vec<u8> = (0..CHUNK_BYTES * 2 + 10)
            .map(|i| u8::try_from(i % 251).unwrap())
            .collect();
        let path = scratch("chunks.pdf", &bytes);
        let mut files = open(&args(&json!({"filePath": path})), true).unwrap();
        let file = &mut files[0];
        assert_eq!(file.spec()["type"], "application/pdf");
        assert_eq!(file.next_chunk().unwrap().len(), CHUNK_BYTES);
        assert_eq!(file.next_chunk().unwrap().len(), CHUNK_BYTES);
        assert_eq!(file.next_chunk().unwrap().len(), 10);
        assert_eq!(file.next_chunk().unwrap(), Vec::<u8>::new());
        file.confirm_unchanged().unwrap();
    }

    #[test]
    fn a_file_that_grows_while_sent_is_refused() {
        let path = scratch("grows.txt", b"hello");
        let mut files = open(&args(&json!({"filePath": path})), true).unwrap();
        read_all(&mut files[0]);
        fs::write(&path, b"hello, world").unwrap();
        assert!(
            files[0]
                .confirm_unchanged()
                .unwrap_err()
                .0
                .contains("changed")
        );
    }

    #[test]
    fn a_directory_or_missing_file_is_refused() {
        let path = scratch("dir.txt", b"x");
        let dir = path.parent().unwrap();
        let e = open(&args(&json!({"filePath": dir})), true).unwrap_err();
        assert!(e.0.contains("not a regular file"), "{e:?}");
        let e = open(&args(&json!({"filePath": dir.join("missing.txt")})), true).unwrap_err();
        assert!(e.0.starts_with("Cannot open file"), "{e:?}");
    }

    #[test]
    fn tabdeputy_own_directories_are_off_limits() {
        let path = scratch("token.txt", b"secret");
        let root = path.parent().unwrap().to_path_buf();
        let e = open_path(
            path.to_str().unwrap(),
            None,
            &[fs::canonicalize(&root).unwrap()],
        )
        .err()
        .unwrap();
        assert!(e.0.starts_with("Refusing to read"), "{e:?}");
        assert!(inside(Path::new("/a/b/c"), Path::new("/a/b")));
        assert!(!inside(Path::new("/a/bc"), Path::new("/a/b")));
    }

    #[test]
    fn home_is_expanded() {
        let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap();
        assert_eq!(expand_home("~/x.txt"), PathBuf::from(&home).join("x.txt"));
        assert_eq!(expand_home("a/~/x"), PathBuf::from("a/~/x"));
    }

    /// An extension that stages files and fails `upload_file` if `fail`.
    fn extension(fail: bool) -> crate::bridge::testing::Handler {
        std::sync::Arc::new(move |method, params| {
            let tab = params["tabId"].as_u64().unwrap_or(42);
            match method {
                "stage_files" => json!({
                    "success": true,
                    "data": json!({"transferId": "t1", "frameId": 3}).to_string(),
                    "resolvedTabId": tab,
                }),
                "file_chunk" | "discard_files" => {
                    json!({"success": true, "data": "{}", "resolvedTabId": tab})
                }
                "upload_file" if fail => json!({
                    "success": false, "error": "Input accepts one file", "errorCode": "invalid_input",
                    "retryable": false, "recoveryAction": "fix_input", "resolvedTabId": tab,
                }),
                "upload_file" => json!({"success": true, "data": "Attached", "resolvedTabId": tab}),
                _ => json!({"success": false, "error": "Unknown action"}),
            }
        })
    }

    async fn call(
        fail: bool,
        local_files: bool,
        arguments: &Value,
    ) -> (CallToolResult, Vec<(String, Value)>) {
        use crate::bridge::testing;
        let dir = testing::records_dir();
        let log = testing::fake_host(&dir, 1, "b1", extension(fail));
        let tools = Tools::new(std::sync::Arc::new(testing::bridge(&dir)), local_files);
        let result = tools.call("upload_file", args(arguments)).await;
        let log = log.lock().unwrap().clone();
        let _ = fs::remove_dir_all(dir);
        (result, log)
    }

    #[tokio::test]
    async fn files_are_staged_sent_in_chunks_then_attached() {
        let bytes = vec![7u8; CHUNK_BYTES + 1];
        let path = scratch("upload.bin", &bytes);
        let (result, log) = call(false, true, &json!({"uid": "f0e2", "filePath": path})).await;
        assert_eq!(result.is_error, Some(false), "{result:?}");
        let methods: Vec<&str> = log.iter().map(|(m, _)| m.as_str()).collect();
        assert_eq!(
            methods,
            ["stage_files", "file_chunk", "file_chunk", "upload_file"]
        );
        assert_eq!(
            log[0].1,
            json!({"uid": "f0e2", "intent": "upload_file",
                   "files": [{"name": "upload.bin", "type": "application/octet-stream", "size": CHUNK_BYTES + 1}]})
        );
        let transfer = json!({"id": "t1", "frameId": 3});
        assert_eq!(log[1].1["transfer"], transfer);
        assert_eq!(log[2].1["offset"], CHUNK_BYTES);
        assert_eq!(
            STANDARD.decode(log[2].1["data"].as_str().unwrap()).unwrap(),
            [7]
        );
        // Pinned to the tab the target was found in, and never the path.
        assert_eq!(
            log[3].1,
            json!({"uid": "f0e2", "transfer": transfer, "tabId": 42})
        );
    }

    #[tokio::test]
    async fn a_failed_action_lets_go_of_the_files() {
        let (result, log) = call(
            true,
            false,
            &json!({"uid": "x", "files": [
                {"name": "a.txt", "data": "YQ=="}, {"name": "b.txt", "data": "Yg=="},
            ]}),
        )
        .await;
        assert_eq!(result.is_error, Some(true));
        let methods: Vec<&str> = log.iter().map(|(m, _)| m.as_str()).collect();
        assert_eq!(
            methods,
            [
                "stage_files",
                "file_chunk",
                "file_chunk",
                "upload_file",
                "discard_files"
            ]
        );
    }

    #[tokio::test]
    async fn a_path_over_http_sends_nothing() {
        let path = scratch("nothing.txt", b"x");
        let (result, log) = call(false, false, &json!({"uid": "x", "filePath": path})).await;
        assert_eq!(result.structured_content.unwrap()["code"], "invalid_input");
        assert_eq!(log, []);
    }

    #[test]
    fn the_transfer_is_read_from_the_reply() {
        let reply = json!(r#"{"transferId": "mcp-transfer-3", "frameId": 2}"#);
        assert_eq!(
            transfer_of(Some(&reply)),
            Some(json!({"id": "mcp-transfer-3", "frameId": 2}))
        );
        assert_eq!(transfer_of(Some(&json!({"frameId": 0}))), None);
    }
}
