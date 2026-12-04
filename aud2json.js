#!/usr/bin/env gjs
// Вывод: две строки JSON — state и playlist (как в вашем протоколе).
const { GLib, Gio } = imports.gi;

const NATIVE = 'org.atheme.audacious';
const ENDPOINTS = [
    ['org.mpris.MediaPlayer2.audacious', '/org/mpris/MediaPlayer2'], // современные версии
    ['org.atheme.audacious', '/org/atheme/audacious'],               // старые (1.4–2.x)
];
// Заглушки yt-dlp: "[deleted video]", "[private video]", "[removed video]" и т. п.
const STUBS = new Set(['[deleted video]', '[private video]', '[removed video]',
    '[unavailable video]', '[live stream unavailable]']);

const conn = Gio.bus_get_sync(Gio.BusType.SESSION, null);
let dest, path;

for (const [d, p] of ENDPOINTS) {
    try {
        conn.call_sync(d, p, NATIVE, 'Version', new GLib.Variant('()', []),
            new GLib.VariantType('(s)'), Gio.DBusCallFlags.NONE, -1, null);
        dest = d; path = p;
        break;
    } catch (e) {}
}
if (!dest) {
    printerr('Audacious не найден на сессионной шине D-Bus');
    imports.system.exit(1);
}

function call(method, args, ret) {
    const reply = conn.call_sync(dest, path, NATIVE, method,
        args === null ? new GLib.Variant('()', []) : args,
        new GLib.VariantType(ret), Gio.DBusCallFlags.NONE, -1, null);
    return reply.recursiveUnpack()[0];
}

function tryGet(fn, fallback) {
    try { const v = fn(); return v || fallback; } catch (e) { return fallback; }
}

// Доступные имена полей тегов — чтобы не дёргать SongTuple вслепую
let fields = new Set();
try { fields = new Set(call('GetTupleFields', null, '(as)')); } catch (e) {}

function tup(pos, field) {
    try {
        const v = call('SongTuple', new GLib.Variant('(us)', [pos, field]), '(v)');
        return (typeof v === 'string' && v) ? v : null;
    } catch (e) { return null; }
}

function firstField(pos, names) {
    for (const n of names) {
        if (fields.size && !fields.has(n)) continue;
        const v = tup(pos, n);
        if (v) return v;
    }
    return null;
}

// Обложка: у Audacious через D-Bus есть только mpris:artUrl (MPRIS-метаданные)
function mprisArt() {
    try {
        const reply = conn.call_sync(dest, path, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', ['org.mpris.MediaPlayer2.Player', 'Metadata']),
            new GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, -1, null);
        const meta = reply.recursiveUnpack()[0];
        return meta && meta['mpris:artUrl'] ? { url: String(meta['mpris:artUrl']) } : null;
    } catch (e) { return null; }
}

const status = call('Status', null, '(s)');   // 'playing' | 'paused' | 'stopped'
const count  = call('Length', null, '(i)');
const pos    = call('Position', null, '(u)'); // 0-based индекс текущего трека
const idle   = status === 'stopped' || count < 1;

const state = {
    type: 'state',
    playing: status === 'playing' && !idle,
    title: '',
    artist: null,
    album: null,
    index: idle ? -1 : pos,
    count: count,
    position: 0,
    duration: null,
    art: null,
    idle: idle,
    url: null,
    source: null,
};

if (!idle) {
    state.position = Math.round(call('Time', null, '(u)')) / 1000; // мс → сек, ≤3 знака
    const frames = call('SongFrames', new GLib.Variant('(u)', [pos]), '(i)');
    state.duration = frames > 0 ? Math.round(frames) / 1000 : null;

    state.title   = tup(pos, 'title')
                 || tryGet(() => call('SongTitle',   new GLib.Variant('(u)', [pos]), '(s)'), '')
                 || tryGet(() => call('SongFilename', new GLib.Variant('(u)', [pos]), '(s)'), '');
    state.artist  = firstField(pos, ['artist', 'album-artist', 'album_artist', 'albumartist', 'uploader', 'channel']);
    state.album   = firstField(pos, ['album', 'playlist-title', 'playlist_title', 'playlist']);
    state.url     = tryGet(() => call('SongFilename', new GLib.Variant('(u)', [pos]), '(s)'), null);
    state.art     = mprisArt();
}

print(JSON.stringify(state));

const entries = [];
for (let i = 0; i < count; i++) {
    const url = tryGet(() => call('SongFilename', new GLib.Variant('(u)', [i]), '(s)'), '');
    let title = tryGet(() => call('SongTitle', new GLib.Variant('(u)', [i]), '(s)'), '');
    if (!title) title = url;
    const unavailable = /^https?:\/\//i.test(url) &&
        (!title || STUBS.has(title.toLowerCase()));
    entries.push({ index: i, title: title, current: !idle && i === pos, url: url, unavailable: unavailable });
}
print(JSON.stringify({ type: 'playlist', entries: entries }));
