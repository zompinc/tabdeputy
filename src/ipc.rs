//! The local channel between a native host and the servers: a named pipe on
//! Windows, a Unix domain socket elsewhere. Only the current user can open
//! either, which is what authenticates a peer (see `docs/design.md`).

use std::io;

use interprocess::local_socket::{
    ListenerOptions,
    tokio::{Listener, Stream, prelude::*},
};

/// A fresh, unguessable-enough endpoint name for a host. Uniqueness is what
/// matters: on Windows the first instance of a pipe name wins, so a name that
/// is already taken makes [`listen`] fail rather than share it.
#[must_use]
pub fn new_endpoint_name(socket_dir: &std::path::Path) -> String {
    // Windows' clock ticks in 100 ns steps, so two names asked for at once
    // can read the same time: the count tells them apart.
    static COUNT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let count = COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos())
        .wrapping_add(u128::from(count) << 20);
    let pid = std::process::id();
    if cfg!(windows) {
        format!("tabhand-{pid}-{nanos:x}")
    } else {
        // Short, because a socket path must fit `sun_path` (104 bytes on
        // macOS) and the directory is already private to tabhand, so needs
        // no prefix. The pid alone is unique among running hosts; the low
        // bits of the time only separate a host from a dead one's leftover.
        let low = nanos & 0xffff_ffff;
        socket_dir
            .join(format!("{pid}-{low:x}.sock"))
            .to_string_lossy()
            .into_owned()
    }
}

/// Starts listening on `endpoint`.
///
/// # Errors
///
/// When the pipe or socket cannot be created, including when the name is
/// already in use.
pub fn listen(endpoint: &str) -> io::Result<Listener> {
    #[cfg(windows)]
    {
        use interprocess::local_socket::{GenericNamespaced, ToNsName};
        use interprocess::os::windows::{
            local_socket::ListenerOptionsExt, security_descriptor::SecurityDescriptor,
        };
        // Protected DACL with one entry: full access for the object's owner,
        // the user who created it. No inherited entries, so no one else.
        // interprocess creates the pipe with FILE_FLAG_FIRST_PIPE_INSTANCE and
        // PIPE_REJECT_REMOTE_CLIENTS.
        let sddl = widestring::U16CString::from_str("D:P(A;;GA;;;OW)")
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
        let sd = SecurityDescriptor::deserialize(&sddl)?;
        ListenerOptions::new()
            .name(endpoint.to_ns_name::<GenericNamespaced>()?)
            .security_descriptor(sd)
            .create_tokio()
    }
    #[cfg(not(windows))]
    {
        use interprocess::local_socket::{GenericFilePath, ToFsName};
        // The socket sits in a 0700 directory (see `paths::hosts_dir`), which
        // is what keeps other users out.
        ListenerOptions::new()
            .name(endpoint.to_fs_name::<GenericFilePath>()?)
            .reclaim_name(true)
            .create_tokio()
    }
}

/// Connects to a host's endpoint.
///
/// # Errors
///
/// When nothing is listening there, typically because the host has exited.
pub async fn connect(endpoint: &str) -> io::Result<Stream> {
    #[cfg(windows)]
    {
        use interprocess::local_socket::{GenericNamespaced, ToNsName};
        Stream::connect(endpoint.to_ns_name::<GenericNamespaced>()?).await
    }
    #[cfg(not(windows))]
    {
        use interprocess::local_socket::{GenericFilePath, ToFsName};
        Stream::connect(endpoint.to_fs_name::<GenericFilePath>()?).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{read_frame, write_frame};
    use serde_json::json;

    #[tokio::test]
    async fn a_client_reaches_the_listener() {
        let dir = std::env::temp_dir();
        let name = new_endpoint_name(&dir);
        let listener = listen(&name).unwrap();
        let server = tokio::spawn(async move {
            let conn = listener.accept().await.unwrap();
            let msg = read_frame(&mut &conn).await.unwrap().unwrap();
            write_frame(&mut &conn, &json!({"echo": msg}))
                .await
                .unwrap();
        });
        let conn = connect(&name).await.unwrap();
        write_frame(&mut &conn, &json!("ping")).await.unwrap();
        let reply = read_frame(&mut &conn).await.unwrap().unwrap();
        assert_eq!(reply, json!({"echo": "ping"}));
        server.await.unwrap();
    }

    #[test]
    fn a_taken_name_is_refused() {
        let name = new_endpoint_name(&std::env::temp_dir());
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let _first = listen(&name).unwrap();
            if cfg!(windows) {
                assert!(listen(&name).is_err());
            }
        });
    }

    // A Unix socket path must fit `sun_path`: 104 bytes on macOS, 108 on
    // Linux. The hosts directory on macOS is
    // ~/Library/Application Support/tabhand/run/hosts, 51 bytes for a short
    // user name.
    #[test]
    fn a_socket_name_fits_a_long_home_on_macos() {
        let dir = std::path::Path::new(
            "/Users/a-rather-long-user-name/Library/Application Support/tabhand/run/hosts",
        );
        let name = new_endpoint_name(dir);
        assert!(name.len() < 104, "{} bytes: {name}", name.len());
    }
}
