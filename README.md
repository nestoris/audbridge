# Audbridge
[MPVBridge](https://github.com/kpg-anon/mpvbridge)-compatible daemon for Audacious (Termux:X11)

Audbridge speaks the [mpvbridge](https://github.com/kpg-anon/mpvbridge) line-JSON protocol on 127.0.0.1:7355 and drives Audacious over D-Bus (MPRIS), so the mpvbridge Android app can control local playback, show the playlist and lockscreen art.

Also ships `audbridge-launch`, a wrapper that starts the daemon on demand before exec'ing Audacious.

## Screenshots:
[![](screen1_th.jpg)](screen1.jpg) [![](screen2_th.jpg)](screen2.jpg)

## Requirements:
`cjs, audacious` in Termux and MPVBridge on your Android device. A D-Bus session bus must be running (e.g. under XFCE in Termux:X11).

## Features

- **Full protocol v1 support**: `hello`/token handshake, `state`, `playlist`, `library` and `refresh-playlist` messages, so the mpvbridge app connects out of the box — no app changes, no patches.
- **Playback control**: play/pause/toggle, next/previous, stop (as pause, per protocol), seek, jump to any track by index — all routed to Audacious over D-Bus.
- **Media session on Android**: lockscreen card, notification controls and headset button taps work through the app's MediaSession, exactly as with the real mpv daemon.
- **Playlist and library**: the app sees the current Audacious playlist (0-based indices, current track highlighted) and a library entry with its live track count. Playlist changes made inside Audacious are picked up and pushed to clients.
- **Shuffle / unshuffle**: implemented by rebuilding the playlist order (Fisher–Yates); the current track is preserved and the original order can be restored.
- **`play-url`**: appends a URL and starts playing it; inserts right after the current track when the running Audacious supports `PlaylistInsUrlString`, falls back to appending on older versions.
- **Cover art**: album art is read from MPRIS metadata (`mpris:artUrl`); local files are sent to the app as inline base64 with a sniffed MIME type, remote `http(s)` URLs are passed through.
- **Rich track metadata**: title/artist/album fields are resolved with fallbacks (`artist` → `album-artist` → `uploader` → …), and known yt-dlp placeholder titles are reported as `unavailable`, so the app can hide dead entries.
- **Multi-client**: several app instances (or debug clients) may be connected at once; state changes are broadcast to all of them.
- **Robust transport**: line-JSON with a 1 MiB line limit, malformed input answered with `error` instead of killing the connection, bad tokens dropped per protocol, silent handling of probe connections.
- **Audacious lifecycle**: when Audacious exits, the daemon broadcasts `bye` and terminates — the app shows "waiting" until the next `audbridge-launch` brings everything back.

## Setup

1. In the mpvbridge app settings set the launch command to `audbridge-launch`.
2. Turn on **Start Termux when the app opens**. The app starts the wrapper through Termux's `RunCommandService`, so `allow-external-apps=true` must be set in `~/.termux/termux.properties` and the app needs the `RUN_COMMAND` permission (it declares it itself; Termux will offer to accept it).
3. Alternatively run `audbridge-launch` manually from a Termux:X11 session — it starts the daemon, waits for port 7355 to come up (polling, up to 2 s), then execs the real Audacious.

The wrapper also exports `DBUS_SESSION_BUS_ADDRESS` from `$PREFIX/tmp/session-bus-address` when the daemon is started outside an XFCE session (e.g. by the app via RUN_COMMAND), so audtool and MPRIS keep working.

## Configuration

The daemon accepts CLI flags and environment variables:

| Flag | Environment | Default | Meaning |
|------|-------------|---------|---------|
| `--host` | — | `127.0.0.1` | Address to bind; loopback is enough for the app |
| `--port` | `MPVBRIDGE_PORT` | `7355` | TCP port to listen on |
| `--token` | — | none | Require `{"type":"hello","token":...}` from clients |

The Audacious MPRIS bus name can be overridden with `MPVBRIDGE_AUDACIOUS_BUS` (default `org.mpris.MediaPlayer2.audacious`).

## Troubleshooting

- **App shows "Waiting for mpvbridge"** — the daemon is not running. Run `audbridge-launch` once in Termux and check the log.
- **Log**: `~/.cache/mpvbridge/daemon.log` (rotated at 1 MiB, previous copy kept as `.log.1`). The wrapper prints there too.
- **Daemon starts but sees no playback** — a D-Bus session bus problem. Run from within the XFCE session, or make sure `$PREFIX/tmp/session-bus-address` exists.
- **Port already in use** — only one daemon can own 7355; the wrapper politely kills stale `audbridge` processes before starting a new one.

## Limitations

- `refresh-playlist` does not run yt-dlp (there is no source playlist in this setup): it answers `done` immediately with the current Audacious playlist. Turn off **Check for new tracks on launch** in the app to avoid the "0 added" toast.
- `load-playlist` / `add-playlist` / `remove-playlist` are stubs: the library exposes a single live snapshot of the Audacious playlist, so there is nothing to load.
- Reshuffling very large playlists rebuilds the whole queue and may briefly stall the daemon.
- `stop` is sent to the app as pause (protocol behaviour), not a real Audacious stop.

## Installation:

### Termux:
```
git clone https://github.com/nestoris/audbridge.git
cd audbridge
bash build-audbridge-deb.sh audbridge.js
dpkg -i audbridge_*_all.deb
```
