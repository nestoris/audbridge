#!/data/data/com.termux/files/usr/bin/bash
# build-audbridge-deb.sh — собирает .deb с демоном audbridge и лаунчером.
# Using: bash build-audbridge-deb.sh [путь/к/audbridge.js]
# Result: ~/mpvbridge-audbridge_<версия>_all.deb
# Installation: dpkg -i ~/mpvbridge-audbridge_*_all.deb
set -euo pipefail

VERSION="0.1.0"
PKG="audbridge"
SRC="${1:-$PWD/audbridge.js}"

command -v dpkg-deb >/dev/null || { echo "No dpkg-deb: pkg install dpkg"; exit 1; }
[ -r "$SRC" ] || { echo "$SRC not found — please provide the path to audbridge.js"; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
ROOT="$WORK/$PKG"
USRBIN="$ROOT/data/data/com.termux/files/usr/bin"

# --- демон: свой shebang (env cjs), остальное — как есть ---
mkdir -p "$USRBIN"
{ echo '#!/data/data/com.termux/files/usr/bin/env cjs'
  tail -n +2 "$SRC"; } > "$USRBIN/audbridge"
chmod 755 "$USRBIN/audbridge"

# --- лаунчер: поднимает демона, потом запускает настоящий Audacious ---
cat > "$USRBIN/audbridge-launch" <<'WRAP'
#!/data/data/com.termux/files/usr/bin/bash
# audbridge-launch — launches the audbridge daemon (if it is not already running) and Audacious
set -u

REAL="$PREFIX/bin/audacious"
DAEMON="$PREFIX/bin/audbridge"
LOGDIR="$HOME/.cache/mpvbridge"
LOGFILE="$LOGDIR/daemon.log"

[ -x "$REAL" ]   || { echo "audbridge-launch: $REAL not found" >&2; exit 1; }
[ -r "$DAEMON" ] || { echo "audbridge-launch: $DAEMON not found" >&2; exit 1; }

mkdir -p "$LOGDIR"

# Ротация лога: не более 1 МБ + одна предыдущая копия.
if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
    apid=$(pgrep -o audacious 2>/dev/null || true)
    [ -n "$apid" ] && export DBUS_SESSION_BUS_ADDRESS="$(tr '\0' '\n' </proc/$apid/environ | sed -n 's/^DBUS_SESSION_BUS_ADDRESS=//p')"
fi

# Подхват адреса шины, когда демон запущен не из XFCE-сессии (RUN_COMMAND).
if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -r "$PREFIX/tmp/session-bus-address" ]; then
    export DBUS_SESSION_BUS_ADDRESS="$(cat "$PREFIX/tmp/session-bus-address")"
fi

if ! (exec 3<>/dev/tcp/127.0.0.1/7355) 2>/dev/null; then
    # Вежливо, затем жёстко — и только свои процессы.
    pkill -f "$DAEMON\$" 2>/dev/null || true
    sleep 0.2
    pkill -9 -f "$DAEMON\$" 2>/dev/null || true
    nohup cjs "$DAEMON" </dev/null >>"$LOGFILE" 2>&1 &
    disown
    for _ in $(seq 1 40); do
        if (exec 3<>/dev/tcp/127.0.0.1/7355) 2>/dev/null; then break; fi
        sleep 0.05
    done
    (exec 3<>/dev/tcp/127.0.0.1/7355) 2>/dev/null || \
        echo "audbridge-launch: daemon failed to open port 7355, see. $LOGFILE" >&2
fi

exec "$REAL" "$@"
WRAP
chmod 755 "$USRBIN/audbridge-launch"

SIZE=$(du -sk "$ROOT/data" | cut -f1)

mkdir -p "$ROOT/DEBIAN"
cat > "$ROOT/DEBIAN/control" <<EOF
Package: $PKG
Version: $VERSION
Architecture: all
Maintainer: Nestoris <voltasar@gmail.com>
Depends: cjs, audacious
Section: sound
Priority: optional
Installed-Size: $SIZE
Homepage: https://github.com/nestoris/audbridge
Description: MPVBridge-compatible daemon for Audacious (Termux)
 audbridge speaks the mpvbridge line-JSON protocol on 127.0.0.1:7355
 and drives Audacious over D-Bus (MPRIS), so the mpvbridge Android
 app can control local playback, show the playlist and lockscreen art.
 Also ships audbridge-launch, a wrapper that starts the daemon on
 demand before exec'ing Audacious.
EOF

chmod 0755 "$ROOT/DEBIAN"
chmod 0644 "$ROOT"/DEBIAN/*
OUT="$PWD/${PKG}_${VERSION}_all.deb"
if ! dpkg-deb --root-owner-group --build "$ROOT" "$OUT" 2>/dev/null; then
    dpkg-deb --build "$ROOT" "$OUT"
fi
echo "Ready: $OUT"
dpkg-deb --info "$OUT"
