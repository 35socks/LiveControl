#!/bin/zsh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
FINAL="${1:-$ROOT/LiveControl.app}"
# Build and sign in a temp folder: the Desktop is synced by a file provider
# that keeps adding com.apple.FinderInfo to the bundle, which codesign rejects.
STAGE="$(mktemp -d)"
OUT="$STAGE/LiveControl.app"
CONTENTS="$OUT/Contents"
RESOURCES="$CONTENTS/Resources"

VERSION="$(/usr/bin/plutil -extract version raw -o - "$ROOT/package.json" 2>/dev/null || sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$ROOT/package.json" | head -1)"
rm -rf "$OUT"
mkdir -p "$RESOURCES/LiveControl"
mkdir -p "$CONTENTS/MacOS"

# Every top-level server module (*.js), so a new file can't be forgotten.
cp "$ROOT"/*.js "$ROOT/package.json" "$ROOT/package-lock.json" "$ROOT/setlist-meta.json" "$RESOURCES/LiveControl/"
cp -R "$ROOT/public" "$RESOURCES/LiveControl/public"
cp -R "$ROOT/node_modules" "$RESOURCES/LiveControl/node_modules"
# The app must ship a self-contained node (official nodejs.org build). Homebrew's
# node links to libnode/libuv/... under /opt/homebrew and dies inside the app
# ("Library not loaded: @rpath/libnode.*.dylib"). Override with NODE_BIN=...
NODE_SRC=""
for candidate in ${NODE_BIN:-} $(which -a node 2>/dev/null) /usr/local/bin/node; do
  [ -x "$candidate" ] || continue
  if ! otool -L "$candidate" | tail -n +2 | grep -qv -e '^[[:space:]]*/usr/lib/' -e '^[[:space:]]*/System/' -e ':$'; then
    NODE_SRC="$candidate"; break
  fi
  echo "Skipping $candidate (not self-contained: needs non-system libraries)"
done
if [ -z "$NODE_SRC" ]; then
  echo "ERROR: no self-contained node found. Install Node from nodejs.org or set NODE_BIN=/path/to/node" >&2
  exit 1
fi
echo "Bundling $NODE_SRC ($("$NODE_SRC" --version))"
cp "$NODE_SRC" "$RESOURCES/node"
chmod +x "$RESOURCES/node"

# App icon (Dock / Finder) + menu bar glyph
cp "$ROOT/icon.png" "$RESOURCES/icon.png"
cp "$ROOT/menubar-icon.png" "$RESOURCES/menubar-icon.png"
ICONSET="$(mktemp -d)/AppIcon.iconset"
mkdir -p "$ICONSET"
for size in 16 32 128 256 512; do
  sips -z $size $size "$ROOT/icon.png" --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
  sips -z $((size * 2)) $((size * 2)) "$ROOT/icon.png" --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$RESOURCES/AppIcon.icns"

clang -fobjc-arc -fmodules -fmodules-cache-path=/private/tmp/livecontrol-module-cache -mmacosx-version-min=13.0 \
  -framework AppKit -framework WebKit -framework CoreImage \
  "$ROOT/LiveControlApp.m" -o "$CONTENTS/MacOS/LiveControl"

cat > "$CONTENTS/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>LiveControl</string>
  <key>CFBundleIdentifier</key><string>com.livecontrol.app</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleName</key><string>LiveControl</string>
  <key>CFBundleDisplayName</key><string>LiveControl</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSUIElement</key><false/>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSLocalNetworkUsageDescription</key><string>LiveControl lets your phone and tablet control Ableton Live over your local network.</string>
</dict></plist>
PLIST

# Use macOS's own xattr: a Python "xattr" earlier in PATH crashes on com.apple.provenance.
find "$OUT" -exec /usr/bin/xattr -c {} + 2>/dev/null || true
/usr/bin/xattr -d com.apple.FinderInfo "$OUT" 2>/dev/null || true
codesign --force --deep --sign - "$OUT"

# Smoke test: start the bundled server exactly as the app does (with Live
# hidden from it, so a running LiveControl keeps its connection) and make
# sure it serves. A build that can't start fails here, not on stage.
SMOKE="$(mktemp -d)"
TMPDIR="$SMOKE/" PORT=0 PORT_FILE="$SMOKE/port" LIVECONTROL_DATA_DIR="$SMOKE" \
  "$RESOURCES/node" "$RESOURCES/LiveControl/server.js" > "$SMOKE/log" 2>&1 &
SMOKE_PID=$!
for _ in {1..40}; do [[ -s "$SMOKE/port" ]] && break; sleep 0.25; done
SMOKE_OK=0
if [[ -s "$SMOKE/port" ]] && curl -sf "http://127.0.0.1:$(cat "$SMOKE/port")/api/state" > /dev/null \
   && curl -sf "http://127.0.0.1:$(cat "$SMOKE/port")/" > /dev/null; then SMOKE_OK=1; fi
kill "$SMOKE_PID" 2>/dev/null || true
if [[ $SMOKE_OK != 1 ]]; then
  echo "ERROR: the built app's server did not start:" >&2
  head -20 "$SMOKE/log" >&2
  exit 1
fi
rm -rf "$SMOKE"
echo "Smoke test passed: bundled server starts and serves"
codesign --verify --deep "$OUT"
rm -rf "$FINAL"
ditto --noextattr --norsrc "$OUT" "$FINAL"
rm -rf "$STAGE"
echo "Built $FINAL (install with: ditto --noextattr --norsrc)"
