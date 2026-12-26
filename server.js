'use strict';
const http = require('http'), fs = require('fs'), fsp = fs.promises, path = require('path'), os = require('os'), crypto = require('crypto'), { Transform } = require('stream'), { pipeline } = require('stream/promises');
const QR = require('qrcode'), yazl = require('yazl'), hotspot = require('./hotspot');
const BASE = path.resolve(process.env.SHAREFLOW_DIR || path.join(os.homedir(), 'Downloads', 'ShareFlow'));
const DATA = path.join(BASE, '.shareflow'), OUT = path.join(DATA, 'outbox'), PART = path.join(DATA, 'partial');
const CHUNK = 4 * 1024 * 1024, MAX = 50 * 1024 ** 3, MIN = 60000, ONLINE = process.env.ONLINE === '1';
// Online mode (hosted relay) has much tighter limits than local mode. Both can be changed with environment variables.
const MAXF = ONLINE ? (+process.env.MAX_FILE_MB || 100) * 1048576 : MAX, ROOM_MAX = (+process.env.ROOM_MB || 300) * 1048576;
const rand = n => crypto.randomBytes(n).toString('base64url'), sha = s => crypto.createHash('sha256').update(s).digest('hex');
let hs = { state: 'off' }, local = null, created = []; const rooms = new Map(), ports = {};
const pub = () => (process.env.PUBLIC_HOST || process.env.RENDER_EXTERNAL_HOSTNAME || '').split(',').filter(Boolean);
const pubOk = h => pub().some(p => h === p || (p[0] === '.' && h.endsWith(p)));
const esc = s => String(s).replace(/[\\;,:"]/g, '\\$&');
async function startHs() {
  if (hs.state === 'starting' || hs.state === 'on') return;
  hs = { state: 'starting' }; const r = await hotspot.run('start');
  hs = r.ok ? { state: 'on', ssid: r.ssid, pass: r.pass, clients: r.clients, ours: r.was !== 'On' } : { state: 'error', error: r.error };
}
const fails = new Map();
const ips = () => Object.entries(os.networkInterfaces()).flatMap(([name, a]) => a.filter(x => x.family === 'IPv4' && !x.internal && !x.address.startsWith('169.254.')).map(x => ({ name, address: x.address })));
function clean(p) {
  const s = String(p).split(/[\\/]+/).filter(x => x && x !== '.' && x !== '..').map(x => {
    x = x.replace(/[<>:"|?*\x00-\x1f]/g, '_').slice(0, 150).replace(/[. ]+$/, '') || '_';
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(x) || x.toLowerCase() === '.shareflow') x = '_' + x;
    return x;
  });
  if (!s.length || s.length > 20) throw [400, 'Invalid file name'];
  return s.join('/');
}
function unique(f) { const e = path.extname(f), b = f.slice(0, f.length - e.length); let n = 1, c = f; while (fs.existsSync(c)) c = `${b} (${++n})${e}`; return c; }
const send = (res, code, obj, h = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(obj)); };
async function body(req) { let s = ''; for await (const c of req) { s += c; if (s.length > 65536) throw [413, 'Request too large']; } try { return JSON.parse(s || '{}') || {}; } catch { throw [400, 'Bad request']; } }
const STATIC = { '/': ['public/index.html', 'text/html'], '/join': ['public/index.html', 'text/html'], '/app.js': ['public/app.js', 'text/javascript'], '/style.css': ['public/style.css', 'text/css'], '/sha256.js': ['node_modules/hash-wasm/dist/sha256.umd.min.js', 'text/javascript'] };

// One room = one pair of devices. Local mode has a single room; online mode creates one per host with its own files and session.
function createRoom(rid) {
  let session = null, pair = null, ip = null, touched = Date.now();
  const items = new Map(), uploads = new Map(), busy = new Set(), live = new Set(), dir = path.join(DATA, 'rooms', rid);
  function end() {
    session = null; pair = null;
    if (ONLINE) for (const id of uploads.keys()) fs.rmSync(path.join(PART, id), { force: true });
    items.clear(); uploads.clear(); live.forEach(r => r.destroy()); live.clear(); fs.rmSync(ONLINE ? dir : OUT, { recursive: true, force: true });
  }
  const expire = () => { if (session && Date.now() > session.expires) end(); };
  async function handle(role, req, res) {
    touched = Date.now(); const url = new URL(req.url, 'http://x'), p = url.pathname, port = req.socket.localPort;
    const hosts = role === 'pc' ? ['localhost', '127.0.0.1'] : ['127.0.0.1', ...ips().map(i => i.address)];
    const host = req.headers.host || ''; if (!hosts.some(h => host === `${h}:${port}`) && !((role === 'phone' || ONLINE) && pubOk(host))) throw [403, 'Unknown host'];
    res.setHeader('content-security-policy', "default-src 'self'; img-src 'self' data:; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'none'");
    res.setHeader('x-content-type-options', 'nosniff'); if (ONLINE) res.setHeader('strict-transport-security', 'max-age=31536000'); res.setHeader('referrer-policy', 'no-referrer'); res.setHeader('cache-control', 'no-store');
    if (req.method === 'GET' && STATIC[p]) { const [f, t] = STATIC[p]; res.writeHead(200, { 'content-type': t + '; charset=utf-8' }); return res.end(await fsp.readFile(path.join(__dirname, f))); }
    if (req.method !== 'GET' && (req.headers['x-sf'] !== '1' || (req.headers.origin && ![`http://${host}`, `https://${host}`].includes(req.headers.origin)))) throw [403, 'Blocked request'];
    expire();
    const sid = /(?:^|; )sid=([\w.-]+)/.exec(req.headers.cookie || '')?.[1];
    const mine = role === 'pc' || !!(session && sid && sha(sid) === session.hash);
    const active = mine && session?.state === 'active';

    if (p === '/api/room' && req.method === 'POST' && rid === 'lobby') {
      const b = await body(req), code = process.env.ACCESS_CODE;
      if (code && sha(String(b.code)) !== sha(code)) throw [401, 'Wrong access code'];
      return newRoom(res);
    }
    if (p === '/api/join' && role === 'phone' && req.method === 'POST') {
      const who = ONLINE ? rid : req.socket.remoteAddress, now = Date.now(), f = (fails.get(who) || []).filter(t => now - t < 5 * MIN);
      if (f.length >= 10) throw [429, 'Too many attempts. Wait 5 minutes.'];
      const { token } = await body(req);
      if (!pair || now > pair.expires || sha(String(token)) !== pair.hash || session) { fails.set(who, [...f, now]); throw [401, 'This QR code is expired or already used. Make a new one on the PC.']; }
      pair = null; const id = `${rid}.${rand(32)}`;
      session = { hash: sha(id), state: 'pending', code: String(crypto.randomInt(1000, 10000)), ip: ONLINE ? 'online' : who, device: /Android[^;)]*(?:; ([^;)]+))?/.exec(req.headers['user-agent'])?.[0] || 'Browser', expires: now + 2 * MIN };
      return send(res, 200, { ok: true }, { 'set-cookie': `sid=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=3720${ONLINE ? '; Secure' : ''}` });
    }
    if (p === '/api/state') {
      const s = mine && session ? { state: session.state, code: session.code, device: session.device, ip: session.ip, left: session.expires - Date.now() } : null;
      const list = active ? [...items.values()].map(({ abs, ...i }) => i) : [];
      return send(res, 200, { role, online: ONLINE, needCode: !!process.env.ACCESS_CODE, session: s, items: list, ...(role === 'pc' ? { ips: ONLINE ? [] : ips(), folder: ONLINE ? undefined : BASE, hs, pub: !ONLINE && pub().length > 0 } : {}) });
    }
    if (p === '/api/disconnect' && req.method === 'POST' && mine) { end(); return send(res, 200, { ok: true }); }
    if (role === 'pc' && req.method === 'POST') {
      if (p === '/api/pair') {
        const b = await body(req), all = ips();
        if (b.hotspot && hs.state !== 'on') throw [503, 'The hotspot is not on yet. ' + (hs.error || 'Wait a few seconds and try again.')];
        const pick = b.hotspot && all.find(i => /Local Area Connection\*/i.test(i.name));
        ip = (pick || all.find(i => i.address === b.ip) || all[0])?.address;
        if (!ip && !ONLINE) throw [503, 'No network found. Connect to Wi-Fi or turn on Mobile Hotspot.'];
        end(); const token = rand(24); pair = { hash: sha(token), expires: Date.now() + 2 * MIN };
        let origin = ONLINE ? `https://${host}` : `http://${ip}:${ports.lan}`;
        if (b.remote) {
          let u; try { u = new URL(b.remote); } catch { }
          if (!u || u.protocol !== 'https:' || !pubOk(u.host)) throw [400, 'This tunnel address is not allowed. Set PUBLIC_HOST first.']; origin = u.origin;
        }
        const link = `${origin}/join#t=${token}${ONLINE ? '&r=' + rid : ''}`;
        const wifi = b.hotspot && !b.remote ? await QR.toDataURL(`WIFI:T:WPA;S:${esc(hs.ssid)};P:${esc(hs.pass)};;`, { width: 320, margin: 2 }) : null;
        return send(res, 200, { link, ip, wifi, ssid: hs.ssid, qr: await QR.toDataURL(link, { width: 320, margin: 2 }) });
      }
      if (!ONLINE && p === '/api/hotspot') { const b = await body(req); if (b.status) { const r = await hotspot.run('status'); if (r.ok) hs.clients = r.clients; return send(res, 200, { clients: hs.clients || 0 }); } if (b.on) startHs(); else { await hotspot.run('stop'); hs = { state: 'off' }; } return send(res, 200, { ok: true }); }
      if (p === '/api/approve' && session?.state === 'pending') { session.state = 'active'; session.expires = Date.now() + 60 * MIN; return send(res, 200, { ok: true }); }
    }
    if (!active) throw [401, 'Not connected. Scan a new QR code.'];
    if (role === 'phone' || ONLINE) { live.add(res); res.on('close', () => live.delete(res)); }
    const other = role === 'pc' ? 'phone' : 'pc';

    if (p === '/api/upload/init' && req.method === 'POST') {
      const b = await body(req), rel = clean(b.path), size = b.size;
      const used = [...items.values(), ...uploads.values()].reduce((n, i) => n + i.size, 0);
      if (!Number.isSafeInteger(size) || size < 0 || size > MAXF || (ONLINE && used + size > ROOM_MAX)) throw [413, 'File is larger than this server allows'];
      if (uploads.size > 5000) throw [429, 'Too many files in one session'];
      const id = sha([rid, role, rel, size, Number(b.mtime)].join('|'));
      await fsp.mkdir(PART, { recursive: true });
      const offset = await fsp.stat(path.join(PART, id)).then(s => s.size, () => 0);
      const d = await fsp.statfs(PART); if (d.bavail * d.bsize < size - offset + 100e6) throw [507, 'Not enough free space on the PC'];
      if (!offset) await fsp.writeFile(path.join(PART, id), '');
      uploads.set(id, { rel, size, role }); return send(res, 200, { id, offset, chunk: CHUNK });
    }
    const m = /^\/api\/upload\/([a-f0-9]{64})(\/done)?$/.exec(p);
    if (m) {
      const id = m[1], u = uploads.get(id), part = path.join(PART, id);
      if (!u || u.role !== role) throw [404, 'Upload not found'];
      if (busy.has(id)) throw [409, 'This file is already uploading'];
      busy.add(id);
      try {
        const have = (await fsp.stat(part)).size;
        if (req.method === 'PUT' && !m[2]) {
          const len = Number(req.headers['content-length']);
          if (Number(url.searchParams.get('offset')) !== have || !(len > 0 && len <= CHUNK && have + len <= u.size)) throw [409, 'Upload position does not match'];
          let n = 0; await pipeline(req, new Transform({ transform(c, e, cb) { n += c.length; cb(n > len ? new Error('Too much data') : null, c); } }), fs.createWriteStream(part, { flags: 'a' }));
          return send(res, 200, { offset: have + n });
        }
        if (req.method === 'POST' && m[2]) {
          const b = await body(req); if (have !== u.size) throw [409, 'File is incomplete'];
          const h = crypto.createHash('sha256'); for await (const c of fs.createReadStream(part)) h.update(c);
          const sum = h.digest('hex');
          if (sum !== b.sha256) { await fsp.rm(part); uploads.delete(id); throw [422, 'Verification failed. Send the file again.']; }
          const root = ONLINE ? dir : role === 'pc' ? OUT : BASE, target = unique(path.join(root, u.rel));
          if (!target.startsWith(root + path.sep)) throw [400, 'Invalid path'];
          await fsp.mkdir(path.dirname(target), { recursive: true }); await fsp.rename(part, target);
          const item = { id: rand(12), path: path.relative(root, target).split(path.sep).join('/'), size: u.size, from: role, sha: sum, abs: target };
          items.set(item.id, item); uploads.delete(id); return send(res, 200, { ok: true });
        }
      } finally { busy.delete(id); }
    }
    const f = /^\/api\/file\/([\w-]+)$/.exec(p);
    if (f && req.method === 'GET') {
      const i = items.get(f[1]); if (!i || i.from !== other) throw [404, 'File not found'];
      const size = (await fsp.stat(i.abs)).size, r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      const a = r ? +r[1] : 0, z = r && r[2] ? Math.min(+r[2], size - 1) : size - 1;
      if (r && (a > z || a >= size)) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end(); }
      res.writeHead(r ? 206 : 200, { 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes', etag: `"${i.sha}"`, 'content-length': size ? z - a + 1 : 0, ...(r ? { 'content-range': `bytes ${a}-${z}/${size}` } : {}), 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(i.abs))}` });
      return size ? pipeline(fs.createReadStream(i.abs, { start: a, end: z }), res) : res.end();
    }
    if (p === '/api/zip' && req.method === 'GET') {
      const zip = new yazl.ZipFile();
      for (const i of items.values()) if (i.from === other) zip.addFile(i.abs, i.path, { compress: false });
      zip.on('error', () => res.destroy()); zip.end();
      res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="ShareFlow-files.zip"' });
      return pipeline(zip.outputStream, res);
    }
    throw [404, 'Not found'];
  }
  return { rid, handle, end, expire, hostHash: null, stale: () => !session && Date.now() - touched > 10 * MIN };
}
function newRoom(res) {
  const now = Date.now(); created = created.filter(t => now - t < MIN);
  if (rooms.size >= (+process.env.MAX_ROOMS || 20) || created.length >= 10) throw [503, 'The server is busy. Try again in a minute.'];
  created.push(now); const rid = rand(6), secret = rand(32), r = createRoom(rid); r.hostHash = sha(secret); rooms.set(rid, r);
  return send(res, 200, { ok: true }, { 'set-cookie': `hk=${rid}.${secret}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=3720` });
}
// Online mode: the host is whoever holds the secret host cookie of a room; everyone else is a guest of the room named in their session cookie.
function route(role, req, res) {
  if (!ONLINE) return local.handle(role, req, res);
  const url = new URL(req.url, 'http://x'), ck = n => new RegExp(`(?:^|; )${n}=([\\w.-]+)`).exec(req.headers.cookie || '')?.[1] || '';
  const [hid, hsec] = ck('hk').split('.'), host = rooms.get(hid);
  if (host && hsec && host.hostHash === sha(hsec)) return host.handle('pc', req, res);
  const guest = rooms.get(url.pathname === '/api/join' ? url.searchParams.get('room') : ck('sid').split('.')[0]);
  return (guest || local).handle('phone', req, res);
}
async function start(pcPort = 4780, lanPort = 4781) {
  await fsp.rm(OUT, { recursive: true, force: true }); await fsp.rm(path.join(DATA, 'rooms'), { recursive: true, force: true }); await fsp.mkdir(PART, { recursive: true });
  for (const f of await fsp.readdir(PART)) { const q = path.join(PART, f); if (Date.now() - (await fsp.stat(q)).mtimeMs > 864e5) await fsp.rm(q); }
  const make = role => http.createServer((q, s) => route(role, q, s).catch(e => {
    if (s.headersSent) return s.destroy();
    const [c, msg] = Array.isArray(e) ? e : [500, 'The PC could not complete this request']; send(s, c, { error: msg }, { connection: 'close' });
  }));
  const listen = (s, p, h) => new Promise((ok, no) => s.once('error', no).listen(p, h, () => ok(s)));
  local = createRoom(ONLINE ? 'lobby' : 'local');
  let pc, lan;
  if (ONLINE) pc = lan = await listen(make('phone'), +process.env.PORT || lanPort, '0.0.0.0');
  else { pc = await listen(make('pc'), pcPort, '127.0.0.1'); lan = await listen(make('phone'), lanPort, '0.0.0.0'); }
  ports.lan = lan.address().port;
  const timer = setInterval(() => { local.expire(); for (const r of [...rooms.values()]) { r.expire(); if (r.stale()) { r.end(); rooms.delete(r.rid); } } }, 1000);
  return { pc, lan, close() { clearInterval(timer); local.end(); rooms.forEach(r => r.end()); rooms.clear(); for (const x of new Set([pc, lan])) { x.close(); x.closeAllConnections(); } } };
}
module.exports = { start, clean };
if (require.main === module) start(+process.env.PC_PORT || 4780, +process.env.LAN_PORT || 4781)
  .then(() => console.log(ONLINE ? `ShareFlow is running in online mode on port ${process.env.PORT || 4781}.` : `ShareFlow is running.\nOn this PC open: http://localhost:${+process.env.PC_PORT || 4780}\nReceived files: ${BASE}\nPress Ctrl+C to stop.`))
  .catch(e => { console.error('Could not start:', e.message); process.exit(1); });
if (require.main === module) process.on('SIGINT', async () => { if (hs.ours) await hotspot.run('stop'); process.exit(0); });
