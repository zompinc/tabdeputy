#!/bin/sh
# Inside the e2e image: starts X, a window manager, a test page server and
# Firefox with tabdeputy loaded, then runs the trusted input and file checks.
set -eu
T=/opt/tabdeputy/tests
SCALE="${SCALE:-1}"
export DISPLAY=:99
# -s 0: no screen saver, which native input would read as a locked screen.
# XVFB_ARGS adds arguments, such as -extension MIT-SCREEN-SAVER to check that
# trusted input refuses an X server without it.
# shellcheck disable=SC2086
Xvfb :99 -screen 0 1600x1000x24 -s 0 -nolisten tcp ${XVFB_ARGS:-} >/tmp/xvfb.log 2>&1 &
while [ ! -e /tmp/.X11-unix/X99 ]; do sleep 0.1; done
openbox >/tmp/openbox.log 2>&1 &

tabdeputy install
python3 -m http.server 47123 --bind 127.0.0.1 -d "$T/site" >/tmp/site.log 2>&1 &

mkdir -p /tmp/profile
cat >/tmp/profile/user.js <<PREFS
user_pref("layout.css.devPixelsPerPx", "$SCALE");
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.aboutwelcome.enabled", false);
user_pref("datareporting.policy.dataSubmissionEnabled", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("dom.disable_open_during_load", true);
PREFS
firefox --profile /tmp/profile --no-remote --remote-debugging-port 9222 about:blank >/tmp/firefox.log 2>&1 &

# Loads the extension and holds the session open until the checks finish.
node --experimental-websocket "$T/install-addon.mts" /opt/tabdeputy/extension >/tmp/addon.log 2>&1 &
ADDON=$!
for _ in $(seq 1 60); do
  tabdeputy doctor 2>/dev/null | grep -q 'connected browser .*: firefox' && break
  sleep 1
done
status=0
node "$T/native-input.mts" /usr/local/bin/tabdeputy || status=$?
# Locked: grab-lock.py grabs the keyboard and pointer as a screen locker
# does, and drives no screen saver extension, like xfce4-screensaver.
if [ "$status" -eq 0 ]; then
  python3 "$T/grab-lock.py" >/tmp/lock.log 2>&1 &
  LOCK=$!
  for _ in $(seq 1 50); do grep -q locked /tmp/lock.log && break; sleep 0.1; done
  if grep -q locked /tmp/lock.log; then
    EXPECT_REFUSED=native_input_grabbed node "$T/native-input.mts" /usr/local/bin/tabdeputy || status=$?
  else
    echo "FAIL the stand-in locker didn't lock:"
    cat /tmp/lock.log
    status=1
  fi
  kill "$LOCK" 2>/dev/null || true
fi
# Files sent by path and by content, and a refused one.
node "$T/files.mts" /usr/local/bin/tabdeputy || status=$?
# A pop-up a click opens, with the pop-up blocker on (remote control turns it off).
node "$T/popups.mts" /usr/local/bin/tabdeputy || status=$?
kill "$ADDON" 2>/dev/null || true
if [ "$status" -ne 0 ]; then
  for log in /tmp/addon.log /tmp/firefox.log; do echo "--- $log"; tail -20 "$log"; done
fi
exit "$status"
