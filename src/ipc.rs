//! The local channel between a native host and the servers: a named pipe on
//! Windows, a Unix domain socket elsewhere. Only the current user can open
//! either, which is what authenticates a peer (see `docs/design.md`).

use std::io;

use interprocess::local_socket::{
    ListenerOptions,
    tokio::{Listener, Stream},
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
        format!("tabdeputy-{pid}-{nanos:x}")
    } else {
        // Short, because a socket path must fit `sun_path` (104 bytes on
        // macOS) and the directory is already private to tabdeputy, so needs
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
/// On Windows also when the pipe is held by another process than the one its
/// name says made it (`PermissionDenied`).
pub async fn connect(endpoint: &str) -> io::Result<Stream> {
    #[cfg(windows)]
    {
        windows_pipe::connect(endpoint).await
    }
    #[cfg(not(windows))]
    {
        use interprocess::local_socket::{GenericFilePath, ToFsName, traits::tokio::Stream as _};
        Stream::connect(endpoint.to_fs_name::<GenericFilePath>()?).await
    }
}

/// The client end of a host's pipe, opened by hand because interprocess opens
/// it with the default security quality of service. At that default whoever
/// holds the pipe can impersonate the caller and act as the user; the owner
/// check on the pipe (see [`listen`]) keeps other users from creating a host's
/// pipe, but not from taking a name a host has let go of. So the pipe is opened
/// at identification level, it has to have been made by this user at no lower
/// an integrity than medium (or this process's, if lower), and the process holding it has to be the
/// one the name says. The pid alone is not enough: Windows reuses pids.
#[cfg(windows)]
mod windows_pipe {
    #![expect(
        unsafe_code,
        reason = "CreateFileW, WaitNamedPipeW and the security calls have no safe wrapper here"
    )]

    use std::{
        ffi::c_void,
        io,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        time::Duration,
    };

    use interprocess::local_socket::{tokio::Stream, traits::StreamCommon};
    use windows::{
        Win32::{
            Foundation::{
                CloseHandle, ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY, GENERIC_READ, GENERIC_WRITE,
                HANDLE, HLOCAL, LocalFree,
            },
            Security::{
                ACE_HEADER, ACL,
                Authorization::{GetSecurityInfo, SE_KERNEL_OBJECT},
                EqualSid, GetAce, GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation,
                IsWellKnownSid, LABEL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION,
                PSECURITY_DESCRIPTOR, PSID, SYSTEM_MANDATORY_LABEL_ACE, TOKEN_MANDATORY_LABEL,
                TOKEN_QUERY, TOKEN_USER, TokenIntegrityLevel, TokenUser,
                WinBuiltinAdministratorsSid,
            },
            Storage::FileSystem::{
                CreateFileW, FILE_FLAG_OVERLAPPED, FILE_SHARE_NONE, OPEN_EXISTING,
                SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
            },
            System::{
                Pipes::WaitNamedPipeW,
                Threading::{GetCurrentProcess, OpenProcessToken},
            },
        },
        core::PCWSTR,
    };

    /// How long one wait for a busy pipe lasts, and how many are made. A host
    /// accepts at once, so a pipe stays busy only for a moment.
    const BUSY_WAIT_MS: u32 = 1_000;
    const BUSY_WAITS: u32 = 5;

    /// `SYSTEM_MANDATORY_LABEL_ACE_TYPE`, and the integrity an object without
    /// a label has (`SECURITY_MANDATORY_MEDIUM_RID`).
    const MANDATORY_LABEL_ACE: u8 = 0x11;
    const MEDIUM_INTEGRITY: u32 = 0x2000;
    /// `INHERIT_ONLY_ACE`, a label meant only for objects made inside this one.
    const INHERIT_ONLY_ACE: u8 = 0x08;

    pub(super) async fn connect(endpoint: &str) -> io::Result<Stream> {
        let path = widestring::U16CString::from_str(format!(r"\\.\pipe\{endpoint}"))
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
        let handle = tokio::task::spawn_blocking(move || {
            let handle = open(&path)?;
            check_creator(&handle)?;
            Ok::<_, io::Error>(handle)
        })
        .await
        .map_err(io::Error::other)??;
        let pipe =
            interprocess::os::windows::named_pipe::local_socket::tokio::Stream::try_from(handle)
                .map_err(|e| io::Error::other(e.to_string()))?;
        let stream = Stream::from(pipe);
        check_holder(endpoint, &stream)?;
        Ok(stream)
    }

    fn open(path: &widestring::U16CStr) -> io::Result<OwnedHandle> {
        let name = PCWSTR(path.as_ptr());
        for _ in 0..=BUSY_WAITS {
            // SAFETY: `name` points at `path`, a NUL-terminated wide string
            // that outlives the call. No security attributes or template.
            let opened = unsafe {
                CreateFileW(
                    name,
                    (GENERIC_READ | GENERIC_WRITE).0,
                    FILE_SHARE_NONE,
                    None,
                    OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                    None,
                )
            };
            match opened {
                // SAFETY: CreateFileW returned a new handle that nothing
                // else owns, and it is not used again.
                Ok(HANDLE(raw)) => return Ok(unsafe { OwnedHandle::from_raw_handle(raw) }),
                Err(e) if e.code() == ERROR_FILE_NOT_FOUND.to_hresult() => {
                    return Err(io::Error::new(io::ErrorKind::NotFound, e));
                }
                Err(e) if e.code() == ERROR_PIPE_BUSY.to_hresult() => {
                    // SAFETY: as above. The result is ignored: the next
                    // CreateFileW says whether an instance came free.
                    let _ = unsafe { WaitNamedPipeW(name, BUSY_WAIT_MS) };
                }
                Err(e) => return Err(io::Error::from(e)),
            }
        }
        Err(io::Error::new(
            io::ErrorKind::TimedOut,
            format!(
                "the host's pipe stayed busy for {} s",
                Duration::from_millis(u64::from(BUSY_WAIT_MS * BUSY_WAITS)).as_secs()
            ),
        ))
    }

    /// The pipe has to belong to this user, at no lower an integrity than
    /// medium, or this process's if that is lower. Another user can't make an object this user owns, and a
    /// lower-integrity process of this user (a sandbox) labels what it makes
    /// with its own level.
    fn check_creator(pipe: &OwnedHandle) -> io::Result<()> {
        let refused = |why: &str| {
            Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("the host's pipe {why}, so it isn't a tabdeputy host's"),
            ))
        };
        let mut owner = PSID::default();
        let mut sacl: *mut ACL = std::ptr::null_mut();
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        // SAFETY: `pipe` is an open handle, opened with GENERIC_READ, which
        // includes READ_CONTROL. The out pointers are valid locals; the owner
        // and SACL point into `descriptor`, which is freed below after their
        // last use.
        let got = unsafe {
            GetSecurityInfo(
                HANDLE(pipe.as_raw_handle()),
                SE_KERNEL_OBJECT,
                OWNER_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
                Some(&raw mut owner),
                None,
                None,
                Some(&raw mut sacl),
                Some(&raw mut descriptor),
            )
        };
        if got.is_err() {
            return Err(io::Error::from_raw_os_error(got.0.cast_signed()));
        }
        let verdict = (|| {
            let token = ProcessToken::open()?;
            let user = token.information(TokenUser)?;
            let level = token.information(TokenIntegrityLevel)?;
            // SAFETY: both buffers hold what GetTokenInformation wrote for
            // their class, so they start with the struct named, and the SIDs
            // they point to live in the same buffers.
            let (me, my_level) = unsafe {
                let user = &*user.as_ptr().cast::<TOKEN_USER>();
                let level = &*level.as_ptr().cast::<TOKEN_MANDATORY_LABEL>();
                (user.User.Sid, rid(level.Label.Sid))
            };
            // SAFETY: `sacl` is null or the SACL inside `descriptor`.
            let pipe_level = unsafe { label_of(sacl) }.unwrap_or(MEDIUM_INTEGRITY);
            // SAFETY: both SIDs are valid: `owner` in `descriptor`, `me` in
            // `user`, which is alive until this closure ends.
            let mine = unsafe { EqualSid(owner, me) }.is_ok();
            // What an elevated process makes belongs to Administrators, so a
            // browser run as administrator starts a host whose pipe does. Only
            // a token with that group enabled can own an object as it, which
            // another standard user or a sandbox can't, and an administrator
            // is outside what this guards against.
            // SAFETY: `owner` is valid, as above.
            let elevated = unsafe { IsWellKnownSid(owner, WinBuiltinAdministratorsSid) }.as_bool();
            if !mine && !elevated {
                return refused("belongs to another user");
            }
            // An elevated server still talks to a host the browser started at
            // medium: only a level below both is a sandbox's.
            if pipe_level < my_level.min(MEDIUM_INTEGRITY) {
                return refused("was made at a lower integrity");
            }
            Ok(())
        })();
        // SAFETY: `descriptor` came from GetSecurityInfo, which allocates it
        // with LocalAlloc, and nothing points into it any more.
        unsafe { LocalFree(Some(HLOCAL(descriptor.0))) };
        verdict
    }

    /// The last subauthority of a mandatory label SID, which is its level.
    ///
    /// # Safety
    ///
    /// `sid` must be a valid SID.
    unsafe fn rid(sid: PSID) -> u32 {
        // SAFETY: the caller's; a valid SID has at least one subauthority
        // when it is a mandatory label.
        unsafe {
            let count = u32::from(*GetSidSubAuthorityCount(sid));
            *GetSidSubAuthority(sid, count.saturating_sub(1))
        }
    }

    /// The level of the first mandatory label in an object's SACL, if any.
    ///
    /// # Safety
    ///
    /// `sacl` must be null or point to a valid ACL.
    unsafe fn label_of(sacl: *const ACL) -> Option<u32> {
        if sacl.is_null() {
            return None;
        }
        // SAFETY: the caller's. Each ACE GetAce returns lies inside the ACL,
        // and a mandatory label ACE's SID starts at `SidStart`.
        unsafe {
            for index in 0..u32::from((*sacl).AceCount) {
                let mut ace: *mut c_void = std::ptr::null_mut();
                if GetAce(sacl, index, &raw mut ace).is_err() {
                    continue;
                }
                let header = &*ace.cast::<ACE_HEADER>();
                if header.AceType == MANDATORY_LABEL_ACE && header.AceFlags & INHERIT_ONLY_ACE == 0
                {
                    let label = ace.cast::<SYSTEM_MANDATORY_LABEL_ACE>();
                    return Some(rid(PSID((&raw mut (*label).SidStart).cast())));
                }
            }
        }
        None
    }

    /// This process's token, closed when dropped.
    struct ProcessToken(HANDLE);

    impl ProcessToken {
        fn open() -> io::Result<Self> {
            let mut token = HANDLE::default();
            // SAFETY: the pseudo-handle needs no closing, and `token` is a
            // valid out pointer.
            unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw mut token) }?;
            Ok(Self(token))
        }

        /// One class of the token's information, in a buffer aligned for the
        /// struct it starts with.
        fn information(
            &self,
            class: windows::Win32::Security::TOKEN_INFORMATION_CLASS,
        ) -> io::Result<Vec<u64>> {
            let mut len = 0u32;
            // SAFETY: a size query: no buffer, and `len` is a valid out
            // pointer. It fails with ERROR_INSUFFICIENT_BUFFER by design.
            let _ = unsafe { GetTokenInformation(self.0, class, None, 0, &raw mut len) };
            let mut buffer = vec![0u64; (len as usize).div_ceil(8)];
            // SAFETY: `buffer` holds at least `len` bytes.
            unsafe {
                GetTokenInformation(
                    self.0,
                    class,
                    Some(buffer.as_mut_ptr().cast()),
                    len,
                    &raw mut len,
                )
            }?;
            Ok(buffer)
        }
    }

    impl Drop for ProcessToken {
        fn drop(&mut self) {
            // SAFETY: the handle came from OpenProcessToken and is closed once.
            let _ = unsafe { CloseHandle(self.0) };
        }
    }

    /// A host's pipe is named `tabdeputy-<pid>-<time>` by the host itself
    /// (`new_endpoint_name`), so the process holding it has to be that pid.
    fn check_holder(endpoint: &str, stream: &Stream) -> io::Result<()> {
        let named = endpoint
            .strip_prefix("tabdeputy-")
            .and_then(|rest| rest.split('-').next())
            .and_then(|pid| pid.parse::<u32>().ok());
        let holder = stream.peer_creds()?.pid();
        if named.is_some() && named == holder {
            return Ok(());
        }
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "the pipe {endpoint} is held by process {}, not the tabdeputy host that made it",
                holder.map_or_else(|| "unknown".to_owned(), |p| p.to_string())
            ),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{read_frame, write_frame};
    use interprocess::local_socket::traits::tokio::Listener as _;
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

    // A pid can be reused after a host exits, so the pid in the name is not
    // enough. A pipe made by a process at a lower integrity than ours (a
    // sandboxed one, or another user's low-integrity process) is not a host's.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_pipe_made_at_a_lower_integrity_is_refused() {
        use interprocess::local_socket::{GenericNamespaced, ToNsName};
        use interprocess::os::windows::{
            local_socket::ListenerOptionsExt, security_descriptor::SecurityDescriptor,
        };
        let name = new_endpoint_name(&std::env::temp_dir());
        // The host's DACL, plus a low mandatory label, as a low-integrity
        // process's objects get.
        let sddl = widestring::U16CString::from_str("D:P(A;;GA;;;OW)S:(ML;;NW;;;LW)").unwrap();
        let _listener = ListenerOptions::new()
            .name(name.as_str().to_ns_name::<GenericNamespaced>().unwrap())
            .security_descriptor(SecurityDescriptor::deserialize(&sddl).unwrap())
            .create_tokio()
            .unwrap();
        let err = connect(&name)
            .await
            .expect_err("connected to a low-integrity pipe");
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied, "{err}");
    }

    // An elevated process's objects belong to BUILTIN\Administrators, so a
    // browser run as administrator starts a host whose pipe isn't owned by the
    // user. Run elevated: `sudo <test binary> --ignored run_as_administrator`.
    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "needs an elevated process"]
    async fn a_host_run_as_administrator_is_reached() {
        let name = new_endpoint_name(&std::env::temp_dir());
        let _listener = listen(&name).unwrap();
        connect(&name).await.unwrap();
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

    // A host's pipe name carries its pid. A pipe under that name held by any
    // other process is a squatter, and the server must not talk to it.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_pipe_held_by_another_process_than_its_name_says_is_refused() {
        let name = format!("tabdeputy-4-{:x}", std::process::id());
        let _listener = listen(&name).unwrap();
        let err = connect(&name).await.expect_err("connected to a squatter");
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied, "{err}");
    }

    // Whoever holds the pipe can impersonate a client that connects at the
    // default level, and act as the user. A host only needs to know who it
    // is talking to.
    #[cfg(windows)]
    #[tokio::test]
    #[expect(
        unsafe_code,
        reason = "Win32 calls to read the level a pipe server gets"
    )]
    async fn the_pipe_server_can_identify_a_client_but_not_act_as_it() {
        use interprocess::local_socket::tokio::Stream;
        use std::os::windows::io::{AsHandle, AsRawHandle};
        use windows::Win32::{
            Foundation::{CloseHandle, HANDLE},
            Security::{
                GetTokenInformation, RevertToSelf, SECURITY_IMPERSONATION_LEVEL,
                SecurityIdentification, TOKEN_QUERY, TokenImpersonationLevel,
            },
            System::{
                Pipes::ImpersonateNamedPipeClient,
                Threading::{GetCurrentThread, OpenThreadToken},
            },
        };

        let name = new_endpoint_name(&std::env::temp_dir());
        let listener = listen(&name).unwrap();
        let server = tokio::spawn(async move {
            let conn = listener.accept().await.unwrap();
            // A server can impersonate only after reading from the client.
            read_frame(&mut &conn).await.unwrap().unwrap();
            let Stream::NamedPipe(pipe) = &conn;
            let pipe = HANDLE(pipe.as_handle().as_raw_handle());
            let mut level = SECURITY_IMPERSONATION_LEVEL::default();
            // SAFETY: `pipe` is the server end of a connected pipe that
            // `conn` keeps open throughout. The token handle is opened here
            // and closed before the thread reverts to its own token, and
            // `level` is the size GetTokenInformation is told it is.
            unsafe {
                ImpersonateNamedPipeClient(pipe).unwrap();
                let mut token = HANDLE::default();
                OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, true, &raw mut token).unwrap();
                let mut len = 0u32;
                GetTokenInformation(
                    token,
                    TokenImpersonationLevel,
                    Some(std::ptr::from_mut(&mut level).cast()),
                    u32::try_from(size_of::<SECURITY_IMPERSONATION_LEVEL>()).unwrap(),
                    &raw mut len,
                )
                .unwrap();
                CloseHandle(token).unwrap();
                RevertToSelf().unwrap();
            }
            level
        });
        let conn = connect(&name).await.unwrap();
        write_frame(&mut &conn, &json!("hello")).await.unwrap();
        assert_eq!(server.await.unwrap(), SecurityIdentification);
    }

    // A Unix socket path must fit `sun_path`: 104 bytes on macOS, 108 on
    // Linux. The hosts directory on macOS is
    // ~/Library/Application Support/tabdeputy/run/hosts, 51 bytes for a short
    // user name.
    #[test]
    fn a_socket_name_fits_a_long_home_on_macos() {
        let dir = std::path::Path::new(
            "/Users/a-rather-long-user-name/Library/Application Support/tabdeputy/run/hosts",
        );
        let name = new_endpoint_name(dir);
        assert!(name.len() < 104, "{} bytes: {name}", name.len());
    }
}
