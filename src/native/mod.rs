//! Trusted input for Firefox, which has no debugger API: real pointer and
//! keyboard events posted through the operating system.
//!
//! The extension works out what to send and where (a plan); this module
//! checks it is safe to take over the user's pointer and keyboard, sends it,
//! and stops if the user takes them back. Windows (`SendInput`) and Linux on
//! `X11` (`XTest`); elsewhere, Wayland included, every call is refused.
//!
//! Before anything is sent: the screen must not be locked, the user must have
//! left the mouse and keyboard alone for [`IDLE_NEEDED`], the browser must own
//! the window in front, and a pointer target must lie in a browser window. One
//! lock file is shared by every tabdeputy server, so two agents never drive the
//! pointer at once.

#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as sys;

#[cfg(target_os = "linux")]
mod x11;
#[cfg(target_os = "linux")]
use x11 as sys;

#[cfg(not(any(windows, target_os = "linux")))]
mod unsupported;
#[cfg(not(any(windows, target_os = "linux")))]
use unsupported as sys;

use std::{fs::File, path::Path, time::Duration};

use serde::Deserialize;

use crate::bridge::ToolError;

/// How long the user must have left the mouse and keyboard alone.
pub const IDLE_NEEDED: Duration = Duration::from_secs(5);
/// How long a call waits for that quiet before giving up.
const IDLE_WAIT: Duration = Duration::from_secs(20);
/// How long a call waits for another server's native input to finish.
const LOCK_WAIT: Duration = Duration::from_secs(30);
const POLL: Duration = Duration::from_millis(100);
/// Between key events, so pages that debounce see each one.
const KEY_PAUSE: Duration = Duration::from_millis(8);
/// How many characters go out between checks that the browser is still in
/// front and the user hasn't taken the pointer back.
const CHECK_EVERY: usize = 20;

/// A point on the screen in physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Point {
    pub x: i32,
    pub y: i32,
}

/// A point the extension found: on the screen, and in the page's viewport,
/// which is what the page reports back for the pointer check.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub device_x: f64,
    pub device_y: f64,
    pub viewport_x: f64,
    pub viewport_y: f64,
}

impl Target {
    #[must_use]
    #[expect(
        clippy::cast_possible_truncation,
        reason = "screen coordinates, rounded, are far inside i32"
    )]
    pub fn screen(&self) -> Point {
        Point {
            x: self.device_x.round() as i32,
            y: self.device_y.round() as i32,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PointerAction {
    Click,
    Hover,
    Drag,
}

/// One keyboard step: a key with modifiers, or text typed as characters.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum KeyStep {
    /// `vk` is a Windows virtual-key code; `modifiers` uses CDP's bits.
    Key {
        vk: u16,
        modifiers: u8,
    },
    Text {
        text: String,
    },
}

/// What the extension asks the server to send.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Plan {
    Pointer {
        action: PointerAction,
        from: Target,
        to: Option<Target>,
        #[serde(default = "one")]
        clicks: u8,
    },
    Keys {
        steps: Vec<KeyStep>,
    },
}

/// Why trusted input can't run on this system at all, if it can't: macOS
/// (not written yet), or a Linux session without X11.
#[must_use]
pub fn unsupported() -> Option<ToolError> {
    sys::unavailable().map(|why| {
        ToolError::new(
            "native_input_unsupported",
            format!("Trusted input in Firefox can't run here: {why} Omit trusted to use synthetic input."),
            "fix_input",
        )
    })
}

/// The parent of process `pid`. For a host, that is the browser, which
/// started it.
#[must_use]
pub fn parent_of(pid: u32) -> Option<u32> {
    sys::parent_of(pid)
}

fn one() -> u8 {
    1
}

// CDP's modifier bits, as the extension's key parser gives them, and the
// virtual keys that press them.
const MODIFIER_KEYS: [(u8, u16); 4] = [(1, 0x12), (2, 0x11), (4, 0x5B), (8, 0x10)];
const VK_RETURN: u16 = 0x0D;
const VK_TAB: u16 = 0x09;
const VK_SHIFT: u16 = 0x10;

fn refused(code: &str, message: impl Into<String>) -> ToolError {
    ToolError::new(code, message, "ask_user")
}

/// Holds the cross-server lock and watches for the user taking over.
pub struct Session {
    _lock: File,
    browser_pid: u32,
    /// Where this session last put the pointer; anything else means the user
    /// moved it.
    expected: Option<Point>,
    /// Where the pointer was before, to put it back.
    start: Option<Point>,
    /// This session holds the left button down (a drag), which grabs the
    /// pointer for the window under it.
    button_down: bool,
}

impl Session {
    /// Takes the lock and checks it is safe to begin: not locked, the user
    /// idle, the browser in front, and `target` (if any) in a browser window.
    ///
    /// # Errors
    ///
    /// A tool error saying which check failed, or that another server's input
    /// is still running after [`LOCK_WAIT`].
    pub async fn begin(
        lock_path: &Path,
        browser_pid: u32,
        target: Option<Point>,
    ) -> Result<Self, ToolError> {
        if let Some(error) = unsupported() {
            return Err(error);
        }
        let lock = take_lock(lock_path).await?;
        wait_for_quiet().await?;
        let session = Self {
            _lock: lock,
            browser_pid,
            expected: None,
            start: sys::cursor(),
            button_down: false,
        };
        session.check_front()?;
        if let Some(point) = target {
            session.check_point(point)?;
        }
        Ok(session)
    }

    fn check_front(&self) -> Result<(), ToolError> {
        if sys::locked() {
            return Err(refused(
                "native_input_locked",
                "The screen is locked, so nothing more was sent. Ask the user to unlock it, or omit trusted to use synthetic input.",
            ));
        }
        if sys::foreground_pid() != Some(self.browser_pid) {
            return Err(refused(
                "native_input_not_front",
                "Firefox is not the window in front, so nothing more was sent: real input goes to whatever is in front. Ask the user to bring Firefox forward, or omit trusted to use synthetic input.",
            ));
        }
        // The pointer is grabbed by Firefox itself while this session's drag
        // holds the button, so only the keyboard is checked then.
        if let Some(device) = sys::grabbed(!self.button_down) {
            return Err(refused(
                "native_input_grabbed",
                format!(
                    "Another program holds the {device} (a screen locker, an open menu or a dialog), so nothing more was sent: real input would go to it. Ask the user to unlock the screen or close what holds it, or omit trusted to use synthetic input."
                ),
            ));
        }
        Ok(())
    }

    fn check_point(&self, point: Point) -> Result<(), ToolError> {
        if sys::pid_at(point) != Some(self.browser_pid) {
            return Err(refused(
                "native_input_covered",
                format!(
                    "The screen point ({}, {}) for this element is not in Firefox's window (another window covers it, or the page is off screen), so nothing was sent. Ask the user to uncover the window, or omit trusted.",
                    point.x, point.y
                ),
            ));
        }
        Ok(())
    }

    /// Fails if the pointer is not where this session last put it.
    fn check_user(&self) -> Result<(), ToolError> {
        if let Some(expected) = self.expected
            && sys::cursor().is_some_and(|now| now != expected)
        {
            return Err(refused(
                "native_input_interrupted",
                "The user moved the mouse during trusted input, so it stopped. Some events may already have been sent; tell the user before retrying.",
            )
            .retryable());
        }
        Ok(())
    }

    /// Moves the pointer to `point`.
    ///
    /// # Errors
    ///
    /// When the user moved the pointer, the browser left the front, or the
    /// move could not be posted.
    pub async fn move_to(&mut self, point: Point) -> Result<(), ToolError> {
        self.check_user()?;
        self.check_front()?;
        self.check_point(point)?;
        posted(sys::move_to(point))?;
        self.expected = Some(point);
        tokio::time::sleep(Duration::from_millis(30)).await;
        Ok(())
    }

    /// Presses and releases the left button `count` times where the pointer is.
    ///
    /// # Errors
    ///
    /// As [`Session::move_to`].
    pub async fn click(&mut self, count: u8) -> Result<(), ToolError> {
        for _ in 0..count.max(1) {
            self.check_user()?;
            posted(sys::left_button(true))?;
            tokio::time::sleep(Duration::from_millis(20)).await;
            posted(sys::left_button(false))?;
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
        Ok(())
    }

    /// Drags from where the pointer is to `to` in steps.
    ///
    /// # Errors
    ///
    /// As [`Session::move_to`].
    pub async fn drag_to(&mut self, from: Point, to: Point) -> Result<(), ToolError> {
        const STEPS: i32 = 12;
        self.check_user()?;
        posted(sys::left_button(true))?;
        self.button_down = true;
        let mut result = Ok(());
        for step in 1..=STEPS {
            let point = Point {
                x: from.x + (to.x - from.x) * step / STEPS,
                y: from.y + (to.y - from.y) * step / STEPS,
            };
            result = self.move_to(point).await;
            if result.is_err() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        // Released whatever happened, so the button is never left held down.
        let released = posted(sys::left_button(false));
        self.button_down = false;
        result.and(released)
    }

    /// Sends key steps, checking every [`CHECK_EVERY`] characters that the
    /// browser is still in front and the pointer untouched.
    ///
    /// # Errors
    ///
    /// As [`Session::move_to`].
    pub async fn keys(&mut self, steps: &[KeyStep]) -> Result<(), ToolError> {
        // The pointer is not this session's to move here, so the user moving
        // it is measured from where it is now.
        self.expected = sys::cursor();
        let result = self.send_keys(steps).await;
        sys::end_keys();
        result
    }

    /// Presses and releases Shift, which types nothing anywhere, so the page
    /// can show that real keys reach it.
    ///
    /// # Errors
    ///
    /// As [`Session::move_to`].
    pub async fn tap_shift(&mut self) -> Result<(), ToolError> {
        self.expected = sys::cursor();
        self.check_front()?;
        let result = self.key(VK_SHIFT, 0).await;
        sys::end_keys();
        result
    }

    async fn send_keys(&mut self, steps: &[KeyStep]) -> Result<(), ToolError> {
        let mut since_check = CHECK_EVERY;
        for step in steps {
            match step {
                KeyStep::Key { vk, modifiers } => {
                    self.check_user()?;
                    self.check_front()?;
                    since_check = 0;
                    self.key(*vk, *modifiers).await?;
                }
                KeyStep::Text { text } => {
                    for ch in text.chars() {
                        if since_check >= CHECK_EVERY {
                            self.check_user()?;
                            self.check_front()?;
                            since_check = 0;
                        }
                        since_check += 1;
                        match ch {
                            '\n' => self.key(VK_RETURN, 0).await?,
                            '\t' => self.key(VK_TAB, 0).await?,
                            '\r' => {}
                            _ => {
                                posted(sys::type_char(ch))?;
                                tokio::time::sleep(KEY_PAUSE).await;
                            }
                        }
                    }
                }
            }
        }
        Ok(())
    }

    async fn key(&mut self, vk: u16, modifiers: u8) -> Result<(), ToolError> {
        let held: Vec<u16> = MODIFIER_KEYS
            .iter()
            .filter(|(bit, _)| modifiers & bit != 0)
            .map(|(_, key)| *key)
            .collect();
        let mut result = Ok(());
        for (index, modifier) in held.iter().enumerate() {
            if let Err(e) = posted(sys::key(*modifier, true)) {
                // Release what was pressed before failing.
                for pressed in held[..index].iter().rev() {
                    sys::key(*pressed, false);
                }
                return Err(e);
            }
        }
        if let Err(e) = posted(sys::key(vk, true)).and_then(|()| posted(sys::key(vk, false))) {
            result = Err(e);
        }
        for modifier in held.iter().rev() {
            sys::key(*modifier, false);
        }
        tokio::time::sleep(KEY_PAUSE).await;
        result
    }

    /// Puts the pointer back where it was, unless the user has moved it.
    pub fn restore_pointer(&self) {
        if let (Some(start), Ok(())) = (self.start, self.check_user()) {
            sys::move_to(start);
        }
    }
}

fn posted(ok: bool) -> Result<(), ToolError> {
    if ok {
        Ok(())
    } else {
        Err(ToolError::new(
            "native_input_blocked",
            "The system refused the input (on Windows, an elevated window in front blocks it; on X11, a key the keyboard map lacks). Omit trusted to use synthetic input.",
            "ask_user",
        ))
    }
}

async fn take_lock(path: &Path) -> Result<File, ToolError> {
    let file = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)
        .map_err(|e| {
            ToolError::new(
                "native_input_unavailable",
                format!("Couldn't open the input lock {}: {e}", path.display()),
                "inspect_error",
            )
        })?;
    let deadline = tokio::time::Instant::now() + LOCK_WAIT;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(std::fs::TryLockError::WouldBlock) if tokio::time::Instant::now() < deadline => {
                tokio::time::sleep(POLL).await;
            }
            Err(_) => {
                return Err(ToolError::new(
                    "native_input_busy",
                    "Another agent is using the real pointer and keyboard. Retry in a moment.",
                    "retry",
                )
                .retryable());
            }
        }
    }
}

async fn wait_for_quiet() -> Result<(), ToolError> {
    let deadline = tokio::time::Instant::now() + IDLE_WAIT;
    loop {
        if sys::idle() >= IDLE_NEEDED {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(ToolError::new(
                "native_input_user_active",
                format!(
                    "The user is using the mouse or keyboard, and trusted input in Firefox waits for {} s without either before taking them over. Retry shortly, or omit trusted to use synthetic input.",
                    IDLE_NEEDED.as_secs()
                ),
                "retry",
            )
            .retryable());
        }
        tokio::time::sleep(POLL).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_the_extensions_plans() {
        let plan: Plan = serde_json::from_value(json!({
            "kind": "pointer", "action": "click", "clicks": 2,
            "from": {"deviceX": 150.4, "deviceY": 99.6, "viewportX": 10, "viewportY": 20},
        }))
        .unwrap();
        let Plan::Pointer {
            action,
            from,
            to,
            clicks,
        } = plan
        else {
            panic!("not a pointer plan");
        };
        assert_eq!(action, PointerAction::Click);
        assert_eq!(from.screen(), Point { x: 150, y: 100 });
        assert!(to.is_none());
        assert_eq!(clicks, 2);

        let plan: Plan = serde_json::from_value(json!({
            "kind": "keys",
            "steps": [{"type": "key", "vk": 65, "modifiers": 2}, {"type": "text", "text": "hi"}],
        }))
        .unwrap();
        let Plan::Keys { steps } = plan else {
            panic!("not a keys plan");
        };
        assert_eq!(
            steps,
            [
                KeyStep::Key {
                    vk: 65,
                    modifiers: 2
                },
                KeyStep::Text { text: "hi".into() }
            ]
        );
    }

    #[tokio::test]
    async fn the_lock_keeps_a_second_session_out() {
        let path =
            std::env::temp_dir().join(format!("tabdeputy-native-lock-{}", std::process::id()));
        let first = take_lock(&path).await.unwrap();
        let second = File::options().write(true).open(&path).unwrap();
        assert!(matches!(
            second.try_lock(),
            Err(std::fs::TryLockError::WouldBlock)
        ));
        drop(first);
        assert!(second.try_lock().is_ok());
        let _ = std::fs::remove_file(&path);
    }
}
