#!/usr/bin/env gjs
// MPVBridge-совместимый мост для Audacious.
// Запуск: gjs audbridge.js [--host 127.0.0.1] [--port 7355] [--token SECRET]
// Транспорт: TCP, строки JSON + \n, broadcast всем клиентам (по mpvbridge_api.md).

imports.gi.versions.Gio = '2.0';
const { GLib, Gio } = imports.gi;

const MAX_LINE_BYTES = 1 << 20;
const POLL_MS = 500;
// Заглушки yt-dlp для флага unavailable
const STUBS = new Set(['[deleted video]', '[private video]', '[removed video]',
    '[unavailable video]', '[live stream unavailable]']);
const ARTIST_FIELDS = ['artist', 'album-artist', 'album_artist', 'albumartist', 'uploader', 'channel'];
const ALBUM_FIELDS  = ['album', 'playlist-title', 'playlist_title', 'playlist'];

let HOST = '127.0.0.1', PORT = 7355, TOKEN = null;
for (let i = 0; i < ARGV.length; i++) {
    if (ARGV[i] === '--port') PORT = parseInt(ARGV[++i], 10);
    else if (ARGV[i] === '--host') HOST = ARGV[++i];
    else if (ARGV[i] === '--token' || ARGV[i] === '--bridge-token') TOKEN = ARGV[++i];
}

// ---------- D-Bus ----------
let bus = null, version = '', fields = new Set();
let lastCore = null, lastPlKey = null, dirtyPlaylist = true, savedOrder = null;
let tupleCache = null, generation = 0;

const D_BUS_TIMEOUT_MS = 1000;

function dcall(method, args, ret) {
    return bus.call_sync('org.atheme.audacious', '/org/atheme/audacious',
        'org.atheme.audacious', method,
        args || new GLib.Variant('()', []),
        new GLib.VariantType(ret), Gio.DBusCallFlags.NONE,
        D_BUS_TIMEOUT_MS, null).recursiveUnpack()[0];
}

function tup(pos, field) {
    try {
        const v = dcall('SongTuple', new GLib.Variant('(us)', [pos, field]), '(v)');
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
function artFromMpris() {
    try {
        const meta = bus.call_sync('org.mpris.MediaPlayer2.audacious', '/org/mpris/MediaPlayer2',
            'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', ['org.mpris.MediaPlayer2.Player', 'Metadata']),
            new GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, -1, null).recursiveUnpack()[0];
        const u = meta && meta['mpris:artUrl'] ? String(meta['mpris:artUrl']) : null;
        if (!u) return null;
        if (!u.startsWith('file://')) return { url: u }; // http(s) — оставляем как есть
        const f = Gio.File.new_for_uri(u);
        const [gb] = f.load_bytes(null);
        const arr = gb && gb.get_data();
        if (!arr || !arr.length || arr.length > (1 << 20)) return null; // пусто или слишком велико
        let mime = 'application/octet-stream';
        if (arr[0] === 0x89 && arr[1] === 0x50) mime = 'image/png';
        else if (arr[0] === 0xFF && arr[1] === 0xD8) mime = 'image/jpeg';
        else if (arr[0] === 0x47 && arr[1] === 0x49 && arr[2] === 0x46) mime = 'image/gif';
        else if (arr[0] === 0x42 && arr[1] === 0x4D) mime = 'image/bmp';
        else if (arr[8] === 0x57 && arr[9] === 0x45 && arr[10] === 0x42 && arr[11] === 0x50) mime = 'image/webp';
        return { data: GLib.base64_encode(arr), mime: mime };
    } catch (e) { return null; }
}

// ---------- state / playlist ----------
function buildState() {
    let st, count, pos;
    try {
        st = dcall('Status', null, '(s)');
        count = dcall('Length', null, '(i)');
        pos = dcall('Position', null, '(u)');
    } catch (e) { return null; }

    const idle = st === 'stopped' || count < 1;
    const s = { type: 'state', playing: st === 'playing' && !idle, title: '',
        artist: null, album: null, index: idle ? -1 : pos, count,
        position: 0, duration: null, art: null, idle, url: null, source: null };

    if (!idle) {
        s.position = Math.round(dcall('Time', null, '(u)')) / 1000; // Time всегда свежий

        // Всё остальное кэшируется по (pos, generation): при проигрывании одного
        // трека меняется только position, а title/artist/... не трогаются.
        if (!tupleCache || tupleCache.pos !== pos || tupleCache.gen !== generation) {
            tupleCache = { pos, gen: generation, title: '', artist: null,
                           album: null, url: null, duration: null, art: null };
            try { const f = dcall('SongFrames', new GLib.Variant('(u)', [pos]), '(i)');
                  if (f > 0) tupleCache.duration = f / 1000; } catch (e) {}
            try { tupleCache.url = dcall('SongFilename', new GLib.Variant('(u)', [pos]), '(s)') || null; } catch (e) {}
            tupleCache.title = tup(pos, 'title') || tupleCache.url || '';
            tupleCache.artist = firstField(pos, ARTIST_FIELDS);
            tupleCache.album  = firstField(pos, ALBUM_FIELDS);
            tupleCache.art = artFromMpris();
        }
        s.title = tupleCache.title;
        s.artist = tupleCache.artist;
        s.album = tupleCache.album;
        s.url = tupleCache.url;
        s.duration = tupleCache.duration;
        s.art = tupleCache.art;
    } else {
        tupleCache = null; // при возврате в idle — сброс
    }
    return s;
}

const titleCache = new Map(); // url → title

function buildPlaylist() {
    let count = 0, pos = 0, st = 'stopped';
    try {
        count = dcall('Length', null, '(i)');
        pos = dcall('Position', null, '(u)');
        st = dcall('Status', null, '(s)');
    } catch (e) {}

    const idle = st === 'stopped' || count < 1;
    const canUseScan = (scanArr.length === count);

    const entries = [];
    for (let i = 0; i < count; i++) {
        // URL берём из scanArr, если он актуален (scanPlaylistStep его только что
        // заполнил), иначе — точечный вызов. Это убирает N вызовов SongFilename
        // при каждом перестроении плейлиста.
        let url = canUseScan && scanArr[i] !== undefined
            ? scanArr[i]
            : (() => { try { return dcall('SongFilename', new GLib.Variant('(u)', [i]), '(s)') || ''; } catch (e) { return ''; } })();

        // title кэшируется по url — одинаковый файл на разных позициях даст один
        // D-Bus вызов за всё время жизни демона.
        let title = titleCache.get(url);
        if (title === undefined) {
            try { title = dcall('SongTitle', new GLib.Variant('(u)', [i]), '(s)') || ''; } catch (e) {}
            if (!title) title = url;
            titleCache.set(url, title);
        }

        const http = /^https?:\/\//i.test(url);
        entries.push({ index: i, title, current: !idle && i === pos,
            url, unavailable: http && STUBS.has(title.toLowerCase()) });
    }
    return { type: 'playlist', entries };
}

// ---------- амортизированная проверка порядка плейлиста ----------
let plCache = null;      // порядок URL, который последним улетел клиентам
let scanArr = [], scanPos = 0, scannedLen = -1;

function broadcastPlaylist() {
    const pl = buildPlaylist();
    sendAll(pl);
    plCache = pl.entries.map(e => e.url);
    scannedLen = pl.entries.length;
    dirtyPlaylist = false;
    return pl;
}

// Скан плейлиста запускаем только когда действительно что-то поменялось:
// (a) изменилась Length, (b) был выставлен dirtyPlaylist, (c) прошло
// больше SCAN_INTERVAL_MS с последнего полного цикла (страховка от ручных
// перестановок в Audacious, которые мы не видим через D-Bus без сигналов).
const SCAN_INTERVAL_MS = 3000;
let lastScanTime = 0;

function scanPlaylistStep() {
    let n;
    try { n = dcall('Length', null, '(i)'); } catch (e) { return; }

    const now = GLib.get_monotonic_time() / 1000; // µs → ms
    const lengthChanged = n !== scannedLen;
    const overdue = (now - lastScanTime) > SCAN_INTERVAL_MS;

    if (!lengthChanged && !dirtyPlaylist && !overdue && plCache) return;

    if (lengthChanged) { scannedLen = n; scanPos = 0; scanArr = []; }
    if (n <= 0) { plCache = []; lastScanTime = now; return; }

    const BATCH = 40, end = Math.min(scanPos + BATCH, n);
    for (let i = scanPos; i < end; i++) {
        let u = '';
        try { u = dcall('SongFilename', new GLib.Variant('(u)', [i]), '(s)') || ''; } catch (e) {}
        scanArr[i] = u;
    }
    scanPos = end;
    if (scanPos >= n) {
        scanPos = 0;
        lastScanTime = now;
        const fresh = scanArr.slice();
        if (plCache && fresh.join('\n') !== plCache.join('\n')) {
            dirtyPlaylist = true;
            printerr('audbridge: the playlist order was changed from an external source');
        }
        plCache = fresh;
    }
}

// ---------- клиенты ----------
const clients = [];
let service = null, serviceStarted = false;

function byteLen(s) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s).length;
    let n = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        n += c < 0x80 ? 1 : (c < 0x800 ? 2 : (c < 0xd800 || c >= 0xe000 ? 3 : 1));
    }
    return n;
}
function send(client, obj) {
    try {
        if (!client.dos.put_string(JSON.stringify(obj) + '\n', null))
            throw new Error('put_string returned false');
    } catch (e) {
        printerr('audbridge: error sending to client: ' + e);
        drop(client);
    }
}

function drop(client) {
    const i = clients.indexOf(client);
    if (i >= 0) clients.splice(i, 1);
    try { client.conn.close(); } catch (e) {}
}
function sendRefresh(client, kind, status) {
    send(client, { type: 'refresh', status: status, added: 0, total: 0,
        reason: null, title: null, url: null, kind: kind });
}
function sendAll(obj) { for (const c of clients.slice()) send(c, obj); }
function sendHello(client) {
    send(client, { type: 'hello', version: 1, mpv: 'Audacious ' + version });
}

function buildLibrary() {
    let count = 0;
    try { count = dcall('Length', null, '(i)'); } catch (e) {}
    return {
        type: 'library',
        playlists: [{
            url: 'audacious://playlist',
            title: 'Audacious',
            count: count,
            fetched: Math.floor(Date.now() / 1000),
            current: true,
        }],
    };
}

function sendSnapshot(client) {
    const s = buildState();
    if (s) send(client, s);
    send(client, buildPlaylist());
    send(client, buildLibrary());
}

function readLoop(client) {
    client.dis.read_line_async(GLib.PRIORITY_DEFAULT, null, (source, res) => {
        let line = null;
        try {
            const r = source.read_line_finish_utf8(res);
            line = r ? r[0] : null;
        } catch (e) { line = null; }
        if (!line) { drop(client); return; }       // EOF / разрыв
        if (line === '') { readLoop(client); return; } // пустые строки игнорируются
        handleLine(client, line);
        if (clients.indexOf(client) >= 0) readLoop(client);
    });
}

function handleLine(client, line) {
    if (byteLen(line) > MAX_LINE_BYTES) {
        send(client, { type: 'error', reason: 'line too long' });
        drop(client); // по протоколу — разрыв
        return;
    }
    printerr('audbridge: << ' + line);
    let msg;
    try { msg = JSON.parse(line); }
    catch (e) { send(client, { type: 'error', reason: 'malformed json' }); return; }
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) {
        send(client, { type: 'error', reason: 'expected a json object' }); return;
    }
    const type = msg.type;
    if (type === 'hello') {
        if (TOKEN && msg.token !== TOKEN) {
            send(client, { type: 'error', reason: 'bad token' });
            drop(client);
            return;
        }
        client.authed = true;
        if (!client.greeted) {
            client.greeted = true;
            sendHello(client);
            sendSnapshot(client);
        }
        return;
    }
    if (TOKEN && !client.authed) {
        send(client, { type: 'error', reason: 'hello first' }); return;
    }
    if (type === 'cmd') {
        const name = msg.name;
        if (typeof name !== 'string' || !COMMANDS.has(name)) {
            send(client, { type: 'error', reason: "unknown command: '" + name + "'" });
            return;
        }
        try {
            COMMANDS.get(name)(client, msg);
        } catch (e) {
            printerr('audbridge: command error ' + name + ': ' + e);
            send(client, { type: 'error', reason: 'command failed: ' + e });
        }
        poll(); // мгновенная реакция на команду
        return;
    }
    send(client, { type: 'error', reason: "unknown message type: '" + type + "'" });
}

// ---------- команды ----------
function status() { return dcall('Status', null, '(s)'); }

function allFilenames() {
    const n = dcall('Length', null, '(i)');
    const files = [];
    for (let i = 0; i < n; i++)
        files.push(dcall('SongFilename', new GLib.Variant('(u)', [i]), '(s)') || '');
    return files;
}
function currentFile() {
    if (status() === 'stopped') return null;
    const pos = dcall('Position', null, '(u)');
    return dcall('SongFilename', new GLib.Variant('(u)', [pos]), '(s)') || null;
}
function restoreOrder(order) {
    const cur = currentFile();
    dcall('Clear', null, '()');
    dcall('AddList', new GLib.Variant('(as)', [order]), '()');
    scannedLen = -1; plCache = null;
    if (cur) {
        const ni = order.indexOf(cur);
        if (ni >= 0) dcall('Jump', new GLib.Variant('(u)', [ni]), '()');
    }
    dirtyPlaylist = true;
}
function reshuffle(shuffle) {
    const n = dcall('Length', null, '(i)');
    if (n < 2) return;
    if (shuffle) {
        savedOrder = allFilenames();
        const files = savedOrder.slice();
        for (let i = n - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            const t = files[i]; files[i] = files[j]; files[j] = t;
        }
        restoreOrder(files);
    } else {
        if (!savedOrder) return; // нечего отменять — игнорируем
        restoreOrder(savedOrder);
        savedOrder = null;
    }
}

const COMMANDS = new Map(Object.entries({
    play()     { if (status() !== 'playing') dcall('Play', null, '()'); },
    pause()    { if (status() === 'playing') dcall('Pause', null, '()'); },
    toggle()   { const s = status();
                 if (s === 'playing') dcall('Pause', null, '()');
                 else dcall('Play', null, '()'); },
    next()     { dcall('Advance', null, '()'); if (status() !== 'playing') dcall('Play', null, '()'); },
    previous() { dcall('Reverse', null, '()'); if (status() !== 'playing') dcall('Play', null, '()'); },
    stop()     { if (status() === 'playing') dcall('Pause', null, '()'); }, // по протоколу НЕ реальный стоп
    seek(client, cmd)  {
        const p = Number(cmd.position);
        printerr('audbridge: seek -> ' + cmd.position);
        if (!isFinite(p) || p < 0) {
            send(client, { type: 'error', reason: 'bad seek position: ' + cmd.position });
            return;
        }
        if (status() === 'stopped') return;
        dcall('Seek', new GLib.Variant('(u)', [Math.round(p * 1000)]), '()'); // сек → мс
        lastCore = null; // seek меняет только позицию — без сброса дифф подавил бы рассылку
    },
    goto(client, cmd)  {
        const i = Math.trunc(Number(cmd.index));
        printerr('audbridge: goto -> ' + cmd.index);
        if (!Number.isInteger(i) || i < 0 || i >= dcall('Length', null, '(i)')) {
            send(client, { type: 'error', reason: 'bad goto index: ' + cmd.index });
            return;
        }
        dcall('Jump', new GLib.Variant('(u)', [i]), '()');
        // Jump меняет только позицию. Play добивает до состояния "играет" —
        // из paused и из stopped одинаково.
        if (status() !== 'playing') dcall('Play', null, '()');
    },
    refresh()  { const s = buildState(); if (s) { sendAll(s); broadcastPlaylist(); } },
    shuffle()  { reshuffle(true); },
    unshuffle(){ reshuffle(false); },
    'play-url'(cmd) {
        const url = String(cmd.url || '');
        if (!url) return;
        const count = dcall('Length', null, '(i)');
        let target = count;
        scannedLen = -1; plCache = null;
        if (count > 0) {
            const pos = dcall('Position', null, '(u)');
            try { // аналог loadfile insert-next-play: вставляем сразу после текущего
                dcall('PlaylistInsUrlString', new GLib.Variant('(si)', [url, pos + 1]), '()');
                target = pos + 1;
            } catch (e) { // старые версии без insert — fallback append
                dcall('PlaylistAdd', new GLib.Variant('(s)', [url]), '()');
                target = count;
            }
        } else {
            dcall('PlaylistAdd', new GLib.Variant('(s)', [url]), '()');
        }
        dcall('Jump', new GLib.Variant('(u)', [target]), '()');
        if (status() !== 'playing') dcall('Play', null, '()');
    },
    library() { sendAll(buildLibrary()); },
    'refresh-playlist'(c) { sendRefresh(c, 'refresh', 'running'); sendRefresh(c, 'refresh', 'done'); },
    'load-playlist'(c)    { sendRefresh(c, 'load', 'done'); broadcastPlaylist(); },
    'add-playlist'(c)     { sendRefresh(c, 'add', 'done'); },
    'remove-playlist'(c)  { sendRefresh(c, 'refresh', 'done'); },
}));

// ---------- рассылка состояния ----------
function poll() {
    const s = buildState();
    if (!s) return true; // watch_name отправит bye
    scanPlaylistStep();  // ловим ручные изменения порядка в Audacious
    const core = JSON.stringify(Object.assign({}, s, { position: 0 }));
    if (core !== lastCore) { lastCore = core; sendAll(s); }
    const key = s.count + ':' + s.index;
    if (dirtyPlaylist || key !== lastPlKey) {
        lastPlKey = key;
        broadcastPlaylist();
    }
    return true;
}

// ---------- запуск ----------
function onAudUp() {
    generation++;           // ← инвалидация кэша: Audacious перезапустился
    tupleCache = null;
    try { version = String(dcall('Version', null, '(s)') || ''); } catch (e) { version = ''; }
    try { fields = new Set(dcall('GetTupleFields', null, '(as)') || []); } catch (e) { fields = new Set(); }
    lastCore = null; dirtyPlaylist = true; // после рестарта Audacious — полная ресинхронизация
    if (serviceStarted) return;
    serviceStarted = true;

    // адрес для привязки: localhost → loopback, числовой IP → как есть, имя хоста → резолвер
    let inet = null;
    try {
        if (HOST === 'localhost')
            inet = Gio.InetAddress.new_loopback(Gio.SocketFamily.IPV4);
        else
            inet = Gio.InetAddress.new_from_string(HOST);
        if (!inet) {
            const resolved = Gio.Resolver.get_default().lookup_by_name_sync(HOST, null);
            inet = resolved && resolved[0];
        }
    } catch (e) { inet = null; }

    service = new Gio.SocketService();
    let ok = false;
    if (inet) {
        try {
            ok = service.add_address(
                Gio.InetSocketAddress.new(inet, PORT),
                Gio.SocketType.STREAM, Gio.SocketProtocol.TCP, null)[0];
        } catch (e) { ok = false; }
    }
    if (!ok) {
        // запасной путь: слушать все интерфейсы
        try { ok = service.add_inet_port(PORT, null); } catch (e) { ok = false; }
        if (ok) printerr('Failed to bind to ' + HOST + ' — listening on all interfaces');
    }
    if (!ok) { printerr('Could not occupy port ' + PORT); imports.system.exit(1); }

    service.connect('incoming', (svc, conn) => {
        const client = { conn: conn, authed: false, greeted: false,
            out: conn.get_output_stream(),
            dos: new Gio.DataOutputStream({ base_stream: conn.get_output_stream() }),
            dis: new Gio.DataInputStream({ base_stream: conn.get_input_stream() }) };
        clients.push(client);
        if (!TOKEN) { client.greeted = true; sendHello(client); sendSnapshot(client); }
        readLoop(client);
        return true;
    });
    printerr('audbridge: listening ' + HOST + ':' + PORT +
        (TOKEN ? ' (token set)' : ' (no token)'));
}

bus = Gio.bus_get_sync(Gio.BusType.SESSION, null);
Gio.bus_watch_name(Gio.BusType.SESSION, 'org.atheme.audacious',
    Gio.BusNameWatcherFlags.NONE,
    (c, name) => onAudUp(),
    (c, name) => {
        sendAll({ type: 'bye' });
        printerr('Audacious has terminated — the bridge is closing');
        imports.system.exit(0);
    });
GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, poll);
new GLib.MainLoop(null, false).run();
