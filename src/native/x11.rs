//! The X11 side of native input: `XTest` for the pointer and keyboard, the
//! screen saver extension for idle time, and the window manager's EWMH
//! properties for the window in front. Wayland is refused: it lets no client
//! inject input or read other windows without a portal.

use std::{
    collections::HashMap,
    error::Error,
    fs,
    sync::{Mutex, PoisonError},
    time::Duration,
};

use x11rb::{
    connection::Connection,
    protocol::{
        screensaver::ConnectionExt as _,
        xproto::{
            AtomEnum, BUTTON_PRESS_EVENT, BUTTON_RELEASE_EVENT, ConnectionExt as _, EventMask,
            GrabMode, GrabStatus, KEY_PRESS_EVENT, KEY_RELEASE_EVENT, MOTION_NOTIFY_EVENT, Window,
        },
        xtest::ConnectionExt as _,
    },
    rust_connection::RustConnection,
};

use super::Point;

type Result<T> = std::result::Result<T, Box<dyn Error>>;

/// The screen saver extension's state while the saver (or a locker that
/// drives it) is showing.
const SCREEN_SAVER_ON: u8 = 1;
/// How long clients get to read a changed keyboard map before a key uses it.
const REMAP_SETTLE: Duration = Duration::from_millis(25);

struct Display {
    conn: RustConnection,
    root: Window,
    net_active_window: u32,
    net_wm_pid: u32,
    /// Keysym to keycode, and whether Shift is needed, as the map stood when
    /// read; dropped when this server changes the map.
    keymap: Option<Keymap>,
    /// A keycode with no keysym, borrowed for characters the map lacks, and
    /// the keysym it holds now.
    scratch: Option<(u8, u32)>,
}

struct Keymap {
    keysyms: HashMap<u32, (u8, bool)>,
    per_keycode: u8,
    empty: Option<u8>,
}

static DISPLAY: Mutex<Option<Display>> = Mutex::new(None);

/// Runs `f` on the display connection, connecting first if needed. A failed
/// call drops the connection, so the next one starts afresh.
fn with<T>(f: impl FnOnce(&mut Display) -> Result<T>) -> Option<T> {
    let mut guard = DISPLAY.lock().unwrap_or_else(PoisonError::into_inner);
    if guard.is_none() {
        *guard = connect().ok();
    }
    let display = guard.as_mut()?;
    match f(display) {
        Ok(value) => Some(value),
        Err(e) => {
            tracing::debug!("X11 call failed: {e}");
            *guard = None;
            None
        }
    }
}

fn connect() -> Result<Display> {
    let (conn, screen) = x11rb::connect(None)?;
    let root = conn.setup().roots[screen].root;
    let net_active_window = conn
        .intern_atom(false, b"_NET_ACTIVE_WINDOW")?
        .reply()?
        .atom;
    let net_wm_pid = conn.intern_atom(false, b"_NET_WM_PID")?.reply()?.atom;
    Ok(Display {
        conn,
        root,
        net_active_window,
        net_wm_pid,
        keymap: None,
        scratch: None,
    })
}

/// Why native input can't run here, if it can't.
///
/// Wayland shows in the environment of a program started in the session,
/// but a client started with only `DISPLAY` set (over ssh, from cron or a
/// service) sees none of it and would reach Xwayland, where `XTest` input never
/// gets to native Wayland windows. Xwayland names itself with its `XWAYLAND`
/// extension, so the X server is asked as well.
pub fn unavailable() -> Option<String> {
    const WAYLAND: &str = "This is a Wayland session, which lets no program send input to another without asking the user each time, and tabdeputy doesn't support that yet.";
    let wayland_env = std::env::var("XDG_SESSION_TYPE").is_ok_and(|t| t == "wayland")
        || std::env::var_os("WAYLAND_DISPLAY").is_some();
    if wayland_env {
        return Some(WAYLAND.to_owned());
    }
    let present = |name: &[u8]| with(|d| Ok(d.conn.query_extension(name)?.reply()?.present));
    match present(b"XWAYLAND") {
        None => return Some("Couldn't connect to the X display (is DISPLAY set?).".to_owned()),
        Some(true) => return Some(WAYLAND.to_owned()),
        Some(false) => {}
    }
    // Without these, input can't be sent, or the idle and lock checks could
    // never pass and the call would wait for an idle user forever.
    for (name, need) in [
        (&b"XTEST"[..], "XTest, which sends the input"),
        (
            &b"MIT-SCREEN-SAVER"[..],
            "the screen saver extension, which says whether the user is idle or the screen is locked",
        ),
    ] {
        if present(name) != Some(true) {
            return Some(format!("This X server lacks {need}."));
        }
    }
    None
}

/// Which device another program has grabbed, if any: the keyboard, or with
/// `pointer` the pointer too. `XTest` input follows a grab, not the focus, so
/// while a screen locker (every X locker grabs the keyboard, whether or not it
/// drives the screen saver extension), an open menu or a dialog holds one,
/// input would go to it. X has no query for a grab; trying to take one tells,
/// and a grab taken is let go at once.
pub fn grabbed(pointer: bool) -> Option<&'static str> {
    with(|d| {
        let keyboard = d
            .conn
            .grab_keyboard(
                false,
                d.root,
                x11rb::CURRENT_TIME,
                GrabMode::ASYNC,
                GrabMode::ASYNC,
            )?
            .reply()?
            .status;
        if keyboard != GrabStatus::SUCCESS {
            return Ok(Some("keyboard"));
        }
        d.conn.ungrab_keyboard(x11rb::CURRENT_TIME)?;
        if pointer {
            let status = d
                .conn
                .grab_pointer(
                    false,
                    d.root,
                    EventMask::NO_EVENT,
                    GrabMode::ASYNC,
                    GrabMode::ASYNC,
                    x11rb::NONE,
                    x11rb::NONE,
                    x11rb::CURRENT_TIME,
                )?
                .reply()?
                .status;
            if status != GrabStatus::SUCCESS {
                return Ok(Some("pointer"));
            }
            d.conn.ungrab_pointer(x11rb::CURRENT_TIME)?;
        }
        d.conn.flush()?;
        Ok(None)
    })
    // No answer from the display: as if held, so nothing is sent.
    .unwrap_or(Some("display"))
}

/// The process that started `pid`, from `/proc`.
pub fn parent_of(pid: u32) -> Option<u32> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // "pid (name) state ppid ...": the name may hold spaces and parentheses,
    // so read from the last ")".
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(1)?.parse().ok()
}

pub fn idle() -> Duration {
    with(|d| {
        let info = d.conn.screensaver_query_info(d.root)?.reply()?;
        Ok(Duration::from_millis(u64::from(info.ms_since_user_input)))
    })
    .unwrap_or(Duration::ZERO)
}

/// Whether the screen saver is showing, which screen lockers on X11 use.
pub fn locked() -> bool {
    with(|d| Ok(d.conn.screensaver_query_info(d.root)?.reply()?.state == SCREEN_SAVER_ON))
        .unwrap_or(true)
}

impl Display {
    fn pid_of(&self, window: Window) -> Result<Option<u32>> {
        let reply = self
            .conn
            .get_property(false, window, self.net_wm_pid, AtomEnum::CARDINAL, 0, 1)?
            .reply()?;
        Ok(reply.value32().and_then(|mut v| v.next()))
    }

    /// The pid of `window` or of the nearest ancestor that names one.
    fn pid_up(&self, mut window: Window) -> Result<Option<u32>> {
        while window != x11rb::NONE && window != self.root {
            if let Some(pid) = self.pid_of(window)? {
                return Ok(Some(pid));
            }
            window = self.conn.query_tree(window)?.reply()?.parent;
        }
        Ok(None)
    }
}

/// The process owning the window in front: the window manager's active
/// window, or without a window manager that says, the window with focus.
pub fn foreground_pid() -> Option<u32> {
    with(|d| {
        let active = d
            .conn
            .get_property(false, d.root, d.net_active_window, AtomEnum::WINDOW, 0, 1)?
            .reply()?
            .value32()
            .and_then(|mut v| v.next())
            .filter(|&w| w != x11rb::NONE);
        let window = match active {
            Some(window) => window,
            None => d.conn.get_input_focus()?.reply()?.focus,
        };
        d.pid_up(window)
    })
    .flatten()
}

/// The process owning the topmost window at a screen point, found by
/// descending from the root through the child at that point until a window
/// names its process.
pub fn pid_at(point: Point) -> Option<u32> {
    let (x, y) = (i16::try_from(point.x).ok()?, i16::try_from(point.y).ok()?);
    with(|d| {
        let mut window = d.root;
        loop {
            let child = d
                .conn
                .translate_coordinates(d.root, window, x, y)?
                .reply()?
                .child;
            if child == x11rb::NONE {
                return Ok(None);
            }
            if let Some(pid) = d.pid_of(child)? {
                return Ok(Some(pid));
            }
            window = child;
        }
    })
    .flatten()
}

pub fn cursor() -> Option<Point> {
    with(|d| {
        let reply = d.conn.query_pointer(d.root)?.reply()?;
        Ok(Point {
            x: i32::from(reply.root_x),
            y: i32::from(reply.root_y),
        })
    })
}

impl Display {
    fn fake(&self, kind: u8, detail: u8, x: i16, y: i16) -> Result<()> {
        self.conn
            .xtest_fake_input(kind, detail, x11rb::CURRENT_TIME, self.root, x, y, 0)?;
        Ok(())
    }

    /// Sends `kind` and waits until the server has handled it, so a failure
    /// shows here and the next event comes after it.
    fn fake_synced(&self, kind: u8, detail: u8, x: i16, y: i16) -> Result<()> {
        self.fake(kind, detail, x, y)?;
        self.conn.get_input_focus()?.reply()?;
        Ok(())
    }

    fn keymap(&mut self) -> Result<&Keymap> {
        if self.keymap.is_none() {
            let setup = self.conn.setup();
            let (min, max) = (setup.min_keycode, setup.max_keycode);
            let reply = self
                .conn
                .get_keyboard_mapping(min, max - min + 1)?
                .reply()?;
            let per = reply.keysyms_per_keycode;
            let mut keysyms = HashMap::new();
            let mut empty = None;
            for (row, code) in reply.keysyms.chunks(usize::from(per).max(1)).zip(min..=max) {
                if row.iter().all(|&k| k == 0) {
                    // The highest empty keycode, away from real keys.
                    empty = Some(code);
                }
                // Unshifted first, so a keysym on both levels needs no Shift.
                for (level, &keysym) in row.iter().take(2).enumerate() {
                    if keysym != 0 {
                        keysyms.entry(keysym).or_insert((code, level == 1));
                    }
                }
            }
            self.keymap = Some(Keymap {
                keysyms,
                per_keycode: per,
                empty,
            });
        }
        Ok(self.keymap.as_ref().expect("filled above"))
    }

    fn tap(&self, code: u8, shift: Option<u8>) -> Result<()> {
        if let Some(shift) = shift {
            self.fake(KEY_PRESS_EVENT, shift, 0, 0)?;
        }
        self.fake(KEY_PRESS_EVENT, code, 0, 0)?;
        self.fake(KEY_RELEASE_EVENT, code, 0, 0)?;
        if let Some(shift) = shift {
            self.fake(KEY_RELEASE_EVENT, shift, 0, 0)?;
        }
        self.conn.get_input_focus()?.reply()?;
        Ok(())
    }

    /// Puts the scratch keycode back to no keysym.
    fn release_scratch(&mut self) -> Result<()> {
        if let Some((code, _)) = self.scratch.take() {
            let per = self.keymap()?.per_keycode;
            let blank = vec![0u32; usize::from(per)];
            self.conn.change_keyboard_mapping(1, code, per, &blank)?;
            self.conn.flush()?;
        }
        Ok(())
    }
}

pub fn move_to(point: Point) -> bool {
    let (Ok(x), Ok(y)) = (i16::try_from(point.x), i16::try_from(point.y)) else {
        return false;
    };
    with(|d| d.fake_synced(MOTION_NOTIFY_EVENT, 0, x, y)).is_some()
}

pub fn left_button(down: bool) -> bool {
    let kind = if down {
        BUTTON_PRESS_EVENT
    } else {
        BUTTON_RELEASE_EVENT
    };
    with(|d| d.fake_synced(kind, 1, 0, 0)).is_some()
}

/// The X keysym for a Windows virtual key, as the extension's plans name keys.
fn keysym_of_vk(vk: u16) -> Option<u32> {
    Some(match vk {
        0x08 => 0xff08, // BackSpace
        0x09 => 0xff09, // Tab
        0x0D => 0xff0d, // Return
        0x10 => 0xffe1, // Shift_L
        0x11 => 0xffe3, // Control_L
        0x12 => 0xffe9, // Alt_L
        0x1B => 0xff1b, // Escape
        0x20 => 0x0020, // space
        0x21 => 0xff55, // Prior (Page Up)
        0x22 => 0xff56, // Next (Page Down)
        0x23 => 0xff57, // End
        0x24 => 0xff50, // Home
        0x25 => 0xff51, // Left
        0x26 => 0xff52, // Up
        0x27 => 0xff53, // Right
        0x28 => 0xff54, // Down
        0x2D => 0xff63, // Insert
        0x2E => 0xffff, // Delete
        0x5B => 0xffeb, // Super_L
        // Digits and letters: the unshifted keysym is the lower-case ASCII.
        0x30..=0x39 => u32::from(vk),
        0x41..=0x5A => u32::from(vk) + 0x20,
        0x70..=0x7B => 0xffbe + u32::from(vk - 0x70), // F1 to F12
        _ => return None,
    })
}

/// A virtual key, down or up.
pub fn key(vk: u16, down: bool) -> bool {
    let Some(keysym) = keysym_of_vk(vk) else {
        return false;
    };
    let kind = if down {
        KEY_PRESS_EVENT
    } else {
        KEY_RELEASE_EVENT
    };
    with(|d| {
        let Some(&(code, _)) = d.keymap()?.keysyms.get(&keysym) else {
            return Err(format!("no key for keysym {keysym:#x}").into());
        };
        d.fake_synced(kind, code, 0, 0)
    })
    .is_some()
}

/// The keysym that types `ch`: Latin-1 keysyms are the code point, the rest
/// are the code point plus `0x0100_0000`.
fn keysym_of_char(ch: char) -> u32 {
    let cp = u32::from(ch);
    if (0x20..=0x7e).contains(&cp) || (0xa0..=0xff).contains(&cp) {
        cp
    } else {
        0x0100_0000 + cp
    }
}

/// One character typed as text. A character the keyboard map has is typed
/// with its key (and Shift if it needs it); any other goes through a spare
/// keycode mapped to it for the moment, so the layout doesn't matter.
pub fn type_char(ch: char) -> bool {
    let keysym = keysym_of_char(ch);
    with(|d| {
        let (found, shift) = {
            let map = d.keymap()?;
            (
                map.keysyms.get(&keysym).copied(),
                map.keysyms.get(&0xffe1).map(|&(c, _)| c),
            )
        };
        if let Some((code, shifted)) = found {
            return d.tap(code, if shifted { shift } else { None });
        }
        let code = match d.scratch {
            Some((code, held)) if held == keysym => code,
            _ => {
                let (code, per) = {
                    let held = d.scratch.map(|(c, _)| c);
                    let map = d.keymap()?;
                    let code = held.or(map.empty).ok_or("no spare keycode")?;
                    (code, map.per_keycode)
                };
                // The same keysym on every level, so Shift doesn't matter.
                let row = vec![keysym; usize::from(per)];
                d.conn.change_keyboard_mapping(1, code, per, &row)?;
                d.conn.get_input_focus()?.reply()?;
                d.scratch = Some((code, keysym));
                std::thread::sleep(REMAP_SETTLE);
                code
            }
        };
        d.tap(code, None)
    })
    .is_some()
}

/// After typing: gives back the borrowed keycode and forgets the map, which
/// the user may change before the next call.
pub fn end_keys() {
    with(|d| {
        // Let clients read the last key before its keysym goes.
        if d.scratch.is_some() {
            std::thread::sleep(REMAP_SETTLE);
        }
        let result = d.release_scratch();
        d.keymap = None;
        result
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keysyms_follow_the_x11_rules() {
        assert_eq!(keysym_of_char('a'), 0x61);
        assert_eq!(keysym_of_char('é'), 0xe9);
        assert_eq!(keysym_of_char('ж'), 0x0100_0436);
        assert_eq!(keysym_of_vk(0x41), Some(0x61));
        assert_eq!(keysym_of_vk(0x0D), Some(0xff0d));
        assert_eq!(keysym_of_vk(0x7B), Some(0xffc9));
        assert_eq!(keysym_of_vk(0xFF), None);
    }

    #[test]
    fn the_parent_comes_from_proc() {
        assert_eq!(
            parent_of(std::process::id()),
            Some(std::os::unix::process::parent_id())
        );
    }
}
