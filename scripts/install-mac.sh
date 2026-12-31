#!/bin/sh
# Installs the latest Rig into /Applications and opens it.
#
#   curl -fsSL https://raw.githubusercontent.com/github-bishwajeet/rigcode/main/scripts/install-mac.sh | sh
#
# Browsers mark downloads as quarantined, which makes macOS say it "could not verify" Rig until the
# app is notarized. Files fetched with curl aren't quarantined, so Rig installed this way opens
# straight away. Set RIG_INSTALL_DIR to install somewhere else, RIG_NO_OPEN=1 to skip opening.
set -eu

FEED="https://github.com/github-bishwajeet/rigcode/releases/latest/download/latest.json"
DIR="${RIG_INSTALL_DIR:-/Applications}"
APP="$DIR/Rig.app"

if [ "$(uname -s)" != Darwin ]; then
  echo "Rig is a Mac app. This installer only runs on macOS." >&2
  exit 1
fi
# uname -m says x86_64 in a Terminal running under Rosetta, so ask the hardware.
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" != 1 ]; then
  echo "Rig needs an Apple Silicon Mac (M1 or newer)." >&2
  exit 1
fi

tmp="$(mktemp -d)"
cleanup() {
  hdiutil detach -quiet "$tmp/mnt" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT

echo "Downloading Rig…"
# The release's own feed names the exact disk image and its SHA-256, so a damaged or swapped
# download isn't installed. (macOS has no Ed25519 tool built in, so the feed's signature, which
# the app itself checks for every update, can't be checked here; this trusts GitHub's https.)
curl -fsSL "$FEED" -o "$tmp/latest.json"
URL="$(plutil -extract url raw -o - "$tmp/latest.json" 2>/dev/null || true)"
SHA="$(plutil -extract sha256 raw -o - "$tmp/latest.json" 2>/dev/null || true)"
case "$URL" in
  https://github.com/github-bishwajeet/rigcode/releases/download/*) ;;
  *)
    echo "Couldn't read the release information. Try again, or download Rig from GitHub." >&2
    exit 1
    ;;
esac
curl -fL --proto '=https' --progress-bar "$URL" -o "$tmp/Rig.dmg"
if [ "$(shasum -a 256 "$tmp/Rig.dmg" | cut -d' ' -f1)" != "$SHA" ]; then
  echo "The download was damaged (its checksum doesn't match). Try again." >&2
  exit 1
fi
hdiutil attach -quiet -nobrowse -readonly -mountpoint "$tmp/mnt" "$tmp/Rig.dmg"
if [ ! -d "$tmp/mnt/Rig.app" ]; then
  echo "The download doesn't contain Rig.app. Try again, or download it from GitHub." >&2
  exit 1
fi
if ! codesign --verify --deep --strict "$tmp/mnt/Rig.app" 2>/dev/null; then
  echo "The downloaded Rig.app failed its signature check. Try again, or download it from GitHub." >&2
  exit 1
fi

if [ -z "${RIG_INSTALL_DIR:-}" ] && pgrep -xq Rig; then
  echo "Quitting the running copy of Rig…"
  osascript -e 'quit app "Rig"' >/dev/null 2>&1 || true
  i=0
  while pgrep -xq Rig; do
    i=$((i + 1))
    if [ "$i" -gt 60 ]; then
      echo "Rig is still running. Quit it, then run this again." >&2
      exit 1
    fi
    sleep 0.5
  done
fi
# A Rig that quit with an update downloaded swaps it in right after; let that finish first.
i=0
while pgrep -f "/updates/install.sh" >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -gt 60 ] && break
  sleep 0.5
done

echo "Installing to $APP"
mkdir -p "$DIR"
as_needed() {
  if [ -w "$DIR" ]; then "$@"; else sudo "$@"; fi
}
[ -w "$DIR" ] || echo "$DIR needs your password to write to."
# Copy next to the old app first and swap at the end, so a failed copy leaves the old Rig working.
NEW="$DIR/.Rig.app.installing"
as_needed rm -rf "$NEW" "$APP.old"
if ! as_needed ditto "$tmp/mnt/Rig.app" "$NEW"; then
  as_needed rm -rf "$NEW"
  echo "Couldn't copy Rig into $DIR (is the disk full?). Your current Rig is unchanged." >&2
  exit 1
fi
if [ -e "$APP" ]; then as_needed mv "$APP" "$APP.old"; fi
if ! as_needed mv "$NEW" "$APP"; then
  [ -e "$APP.old" ] && as_needed mv "$APP.old" "$APP"
  echo "Couldn't install Rig into $DIR." >&2
  exit 1
fi
as_needed rm -rf "$APP.old"
# In case the app was copied from a quarantined download before.
as_needed xattr -dr com.apple.quarantine "$APP" 2>/dev/null || true

if [ -d "$DIR/Loom.app" ]; then
  echo "Note: Loom.app is the old name of Rig. Your data moves over when Rig opens; you can delete Loom."
fi

echo "Rig is installed."
if [ -z "${RIG_NO_OPEN:-}" ]; then open "$APP"; fi
