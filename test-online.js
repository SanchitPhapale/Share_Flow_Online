// Online (hosted relay) mode. Runs in its own process so ONLINE is set before the server loads.
const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'sfo-'));
Object.assign(process.env, { ONLINE: '1', PORT: '47991', PUBLIC_HOST: 'localhost:47991', SHAREFLOW_DIR: dir, ACCESS_CODE: 'let-me-in', MAX_FILE_MB: '3', ROOM_MB: '5' });
const test = require('node:test'), assert = require('assert'), fs = require('fs'), path = require('path'), http = require('http'), crypto = require('crypto');
const { start } = require('./server'), B = 'http://localhost:47991';
const who = () => ({
  jar: {}, async call(u, o = {}) {
    const ck = Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const r = await fetch(B + u, { method: o.method || (o.body ? 'POST' : 'GET'), body: o.body, headers: { 'x-sf': '1', cookie: ck, ...o.headers } });
    for (const c of r.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); this.jar[k] = v; } return r;
  },
  json(u, b) { return this.call(u, { body: JSON.stringify(b || {}) }).then(r => r.json().then(j => ({ status: r.status, ...j }))); }
});
async function room(host, guest) {
  assert.equal((await host.json('/api/room', { code: 'let-me-in' })).status, 200);
  const p = await host.json('/api/pair', {}), q = new URLSearchParams(p.link.split('#')[1]);
  assert.equal((await guest.json('/api/join?room=' + q.get('r'), { token: q.get('t') })).status, 200);
  assert.equal((await host.json('/api/approve')).status, 200); return p;
}
async function put(who, name, data) {
  const init = await who.json('/api/upload/init', { path: name, size: data.length, mtime: 1 }); if (init.error) return init;
  await who.call(`/api/upload/${init.id}?offset=0`, { method: 'PUT', body: data });
  return who.json(`/api/upload/${init.id}/done`, { sha256: crypto.createHash('sha256').update(data).digest('hex') });
}
test('online relay: rooms, isolation, limits, cleanup', async t => {
  const s = await start(); t.after(() => s.close());
  const v = who(), st = await (await v.call('/api/state')).json();
  assert.equal(st.online, true); assert.equal(st.role, 'phone'); assert.equal(st.needCode, true);
  assert.equal((await v.json('/api/room', { code: 'wrong' })).status, 401, 'access code required');
  assert.equal((await fetch(B + '/api/room', { method: 'POST' })).status, 403, 'CSRF header required');
  const h1 = who(), g1 = who(), h2 = who(), g2 = who(), p = await room(h1, g1); await room(h2, g2);
  assert.ok(p.link.startsWith('https://localhost:47991/join#t='));
  assert.equal((await g1.json('/api/join?room=' + new URLSearchParams(p.link.split('#')[1]).get('r'), { token: 'x' })).status, 401, 'token is single use');
  const data = crypto.randomBytes(1e6);
  assert.equal((await put(g1, 'Trip/a.bin', data)).ok, true, 'guest to host'); assert.equal((await put(h1, 'b.bin', data)).ok, true, 'host to guest');
  const hs = await (await h1.call('/api/state')).json(), gs = await (await g1.call('/api/state')).json();
  assert.equal(hs.items.length, 2); assert.equal(hs.folder, undefined);
  const item = hs.items.find(i => i.from === 'phone');
  assert.ok(Buffer.from(await (await h1.call('/api/file/' + item.id)).arrayBuffer()).equals(data));
  assert.equal((await h2.call('/api/file/' + item.id)).status, 404, 'other rooms cannot read it');
  assert.equal((await g2.call('/api/file/' + gs.items[0].id)).status, 404);
  assert.equal((await put(g1, 'big.bin', Buffer.alloc(4e6))).status, 413, 'file size limit');
  assert.equal((await who().json('/api/upload/init', { path: 'x', size: 1, mtime: 1 })).status, 401, 'anonymous blocked');
  assert.equal((await new Promise(r => http.get({ port: 47991, path: '/', headers: { host: 'evil.com' } }, x => { x.resume(); r(x.statusCode); }))), 403, 'bad host');
  const roomsDir = path.join(dir, '.shareflow', 'rooms'); assert.equal(fs.readdirSync(roomsDir).length, 1);
  await h1.json('/api/disconnect'); assert.equal(fs.readdirSync(roomsDir).length, 0, 'files deleted when the session ends');
  assert.equal((await g1.json('/api/upload/init', { path: 'x', size: 1, mtime: 1 })).status, 401, 'guest session invalid after disconnect');
});
