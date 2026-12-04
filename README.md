# Audbridge
[MPVBridge](https://github.com/kpg-anon/mpvbridge)-compatible daemon for Audacious (Termux:X11)

Audbridge speaks the [mpvbridge](https://github.com/kpg-anon/mpvbridge) line-JSON protocol on 127.0.0.1:7355 and drives Audacious over D-Bus (MPRIS), so the mpvbridge Android app can control local playback, show the playlist and lockscreen art.

Also ships `audbridge-launch`, a wrapper that starts the daemon on demand before exec'ing Audacious.

## Requirements:
`gjs, audacious` in Termux and MPVBridge on your Android device

## Installation:

### Termux:
```
git clone https://github.com/nestoris/audbridge.git
cd audbridge
bash build-audbridge-deb.sh audbridge.js
dpkg -i audbridge_*_all.deb
```
