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
if [ -f "$LOGFILE" ] && [ "$(wc -c <"$LOGFILE")" -gt 1048576 ]; then
    mv -f "$LOGFILE" "$LOGFILE.1"
fi

# Подхват адреса шины, когда демон запущен не из XFCE-сессии (RUN_COMMAND).
if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -r "$PREFIX/tmp/session-bus-address" ]; then
    export DBUS_SESSION_BUS_ADDRESS="$(cat "$PREFIX/tmp/session-bus-address")"
fi

if ! (exec 3<>/dev/tcp/127.0.0.1/7355) 2>/dev/null; then
    # Вежливо, затем жёстко — и только свои процессы.
    pkill -f "$DAEMON" 2>/dev/null || true
    sleep 0.2
    pkill -9 -f "$DAEMON" 2>/dev/null || true
    nohup cjs "$DAEMON" </dev/null >>"$LOGFILE" 2>&1 &
    disown
    for _ in $(seq 1 40); do
        if (exec 3<>/dev/tcp/127.0.0.1/7355) 2>/dev/null; then break; fi
        sleep 0.05
    done
    (exec 3<>/dev/tcp/127.0.0.1/7355) 2>/dev/null || \
        echo "audbridge-launch: daemon failed to open port 7355, see $LOGFILE" >&2
fi

exec "$REAL" "$@"
