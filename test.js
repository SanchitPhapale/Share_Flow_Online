const test = require('node:test'), assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const dir = process.env.SHAREFLOW_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-'));
const { start, clean } = require('./server');
test('unsafe names are neutralised', () => { assert.equal(clean('../../a\\..\\b:c.txt'), 'a/b_c.txt'); assert.equal(clean('CON.txt'), '_CON.txt'); assert.throws(() => clean('../..')); });
test('pair, approve, transfer both ways, disconnect', async t => {
  const s = await start(0, 0); t.after(() => s.close());
  const PC = `http://127.0.0.1:${s.pc.address().port}`, PH = `http://127.0.0.1:${s.lan.address().port}`; let cookie = '';
  const call = (base, url, o = {}) => fetch(base + url, { method: 'POST', ...o, headers: { 'x-sf': '1', cookie: base === PH ? cookie : '', ...o.headers } });
  const json = o => ({ body: JSON.stringify(o) });
  const pair = await (await call(PC, '/api/pair', json({}))).json();
  if (pair.error) return t.skip('no network interface');
  const token = pair.link.split('#t=')[1];
  const joined = await call(PH, '/api/join', json({ token })); assert.equal(joined.status, 200); cookie = joined.headers.get('set-cookie').split(';')[0];
  assert.equal((await call(PH, '/api/join', json({ token }))).status, 401, 'token is single use');
  const init = json({ path: 'Folder/sub/a.bin', size: 5e6, mtime: 1 });
  assert.equal((await call(PH, '/api/upload/init', init)).status, 401, 'blocked before approval');
  await call(PC, '/api/approve');
  const data = crypto.randomBytes(5e6), sha256 = crypto.createHash('sha256').update(data).digest('hex');
  for (const [from, to] of [[PH, PC], [PC, PH]]) {
    let u = await (await call(from, '/api/upload/init', init)).json();
    await call(from, `/api/upload/${u.id}?offset=0`, { method: 'PUT', body: data.subarray(0, u.chunk) });
    u = await (await call(from, '/api/upload/init', init)).json(); assert.equal(u.offset, u.chunk, 'resume offset');
    await call(from, `/api/upload/${u.id}?offset=${u.offset}`, { method: 'PUT', body: data.subarray(u.offset) });
    assert.equal((await call(from, `/api/upload/${u.id}/done`, json({ sha256 }))).status, 200);
    const st = await (await call(to, '/api/state', { method: 'GET' })).json(), item = st.items.find(i => i.from === (from === PH ? 'phone' : 'pc'));
    const got = await call(to, '/api/file/' + item.id, { method: 'GET' }); assert.ok(Buffer.from(await got.arrayBuffer()).equals(data));
    const part = await call(to, '/api/file/' + item.id, { method: 'GET', headers: { range: 'bytes=10-19' } }); assert.equal(part.status, 206);
    const zip = await call(to, '/api/zip', { method: 'GET' }); assert.equal(Buffer.from(await zip.arrayBuffer()).subarray(0, 2).toString(), 'PK');
  }
  assert.ok(fs.existsSync(path.join(dir, 'Folder/sub/a.bin')));
  assert.equal((await fetch(PC + '/api/disconnect', { method: 'POST' })).status, 403, 'cross-site request blocked');
  await call(PC, '/api/disconnect');
  assert.equal((await call(PH, '/api/upload/init', init)).status, 401);
});
test('hotspot Wi-Fi QR and Cloudflare tunnel address', async t => {
  require('./hotspot').run = async () => ({ ok: true, was: 'Off', ssid: 'My;Net', pass: 'p:w', clients: 2 }); process.env.PUBLIC_HOST = '.trycloudflare.com';
  const s = await start(0, 0); t.after(() => s.close()); const PC = `http://127.0.0.1:${s.pc.address().port}`, lan = s.lan.address().port;
  const call = (u, b) => fetch(PC + u, { method: 'POST', headers: { 'x-sf': '1' }, body: JSON.stringify(b) });
  await call('/api/hotspot', { on: true }); await new Promise(r => setTimeout(r, 100));
  const st = await (await fetch(PC + '/api/state')).json(); assert.equal(st.hs.state, 'on'); assert.equal((await (await call('/api/hotspot', { status: true })).json()).clients, 2); assert.ok(st.pub);
  const hsq = await (await call('/api/pair', { hotspot: true })).json(); if (hsq.error) return t.skip('no network interface');
  assert.ok(hsq.wifi.startsWith('data:image/png')); assert.equal(hsq.ssid, 'My;Net');
  const rem = await (await call('/api/pair', { remote: 'https://abc.trycloudflare.com' })).json(); assert.ok(rem.link.startsWith('https://abc.trycloudflare.com/join#t='));
  assert.equal((await call('/api/pair', { remote: 'https://evil.com' })).status, 400);
  const get = host => new Promise(r => require('http').get({ port: lan, path: '/api/state', headers: { host } }, x => { x.resume(); r(x.statusCode); }));
  assert.equal(await get('abc.trycloudflare.com'), 200); assert.equal(await get('evil.com'), 403);
});
