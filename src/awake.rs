//! Keeps the computer awake with its screen on while a value lives, for
//! `ask_human`: a browser whose screen is off or asleep draws nothing, so the
//! tab can't be shown, and a capture of it waits until the screen is back.
//!
//! Windows asks through `SetThreadExecutionState` from a thread kept for it,
//! as the request belongs to the thread that made it. macOS runs
//! `caffeinate`. Elsewhere it does nothing.

/// Holds the screen on until dropped.
pub(crate) struct KeepAwake {
    #[cfg(windows)]
    _release: std::sync::mpsc::Sender<()>,
    #[cfg(target_os = "macos")]
    child: Option<std::process::Child>,
}

impl KeepAwake {
    pub(crate) fn new() -> Self {
        Self {
            #[cfg(windows)]
            _release: windows::hold(),
            #[cfg(target_os = "macos")]
            child: std::process::Command::new("caffeinate")
                // The display and the system, until this process exits at the
                // latest.
                .args(["-d", "-i", "-w", &std::process::id().to_string()])
                .spawn()
                .inspect_err(|e| tracing::warn!("caffeinate: {e}"))
                .ok(),
        }
    }
}

#[cfg(target_os = "macos")]
impl Drop for KeepAwake {
    fn drop(&mut self) {
        if let Some(child) = &mut self.child {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[cfg(windows)]
mod windows {
    #![expect(
        unsafe_code,
        reason = "the power request is only reachable through FFI"
    )]

    use std::sync::mpsc;

    use windows::Win32::System::Power::{
        ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED, SetThreadExecutionState,
    };

    /// Starts a thread that holds the screen on until the returned sender is
    /// dropped.
    pub(super) fn hold() -> mpsc::Sender<()> {
        let (release, released) = mpsc::channel::<()>();
        std::thread::spawn(move || {
            // SAFETY: takes only flags and changes this thread's request.
            unsafe {
                SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED)
            };
            // Returns once the sender is dropped.
            let _ = released.recv();
            // SAFETY: as above; clears the request.
            unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
        });
        release
    }
}
