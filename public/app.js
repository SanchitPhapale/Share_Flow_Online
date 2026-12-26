'use strict';
const $ = id => document.getElementById(id);
let role, connected = false, queue = Promise.resolve(), shown = '', hasSession = false, online = false;
const size = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(2) + ' GB';
const el = (tag, text) => { const e = document.createElement(tag); e.textContent = text; return e; };
const fail = m => { $('error').textContent = m; $('error').hidden = !m; };
async function api(url, data, opt = {}) {
  let r; try { r = await fetch(url, { method: data ? 'POST' : 'GET', body: data && JSON.stringify(data), ...opt, headers: { 'x-sf': '1' } }); }
  catch (e) { if (e.name === 'AbortError') throw e; throw new Error('Can’t reach the PC. Check the network and that ShareFlow is running.'); }
  const j = await r.json(); if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status }); return j;
}
const load = () => { try { return JSON.parse(localStorage.getItem('sf-history')) || []; } catch { return []; } };
function log(name, bytes, dir, status, secs) {
  try { localStorage.setItem('sf-history', JSON.stringify([{ name, bytes, dir, status, secs, at: Date.now(), on: role }, ...load()].slice(0, 200))); } catch { }
  history_();
}
function history_() {
  const want = $('filter').value;
  $('history').replaceChildren(...load().filter(h => !want || h.status === want).map(h => {
    const li = el('li', h.name); li.append(el('small', `${h.dir}, ${size(h.bytes)}, ${h.status}${h.secs ? `, ${h.secs} s` : ''}, this ${h.on}, ${new Date(h.at).toLocaleString()}`)); return li;
  }));
}
function add(file) {
  const name = file.webkitRelativePath || file.name, li = el('li', name), bar = document.createElement('progress'), note = el('small', 'Waiting'), stop = el('button', 'Cancel'), ctl = new AbortController();
  bar.max = file.size || 1; bar.value = 0; stop.className = 'plain'; stop.onclick = () => { ctl.abort(); note.textContent = 'Cancelled'; stop.remove(); };
  li.append(bar, note, stop); $('queue').append(li);
  queue = queue.then(async () => {
    const began = Date.now(); let status = 'Verified';
    try { await upload(file, name, bar, note, ctl.signal); bar.value = bar.max; note.textContent = 'Completed and verified'; }
    catch (e) { status = ctl.signal.aborted ? 'Cancelled' : 'Failed'; note.textContent = status === 'Failed' ? `Failed: ${e.message} Choose the file again to resume.` : status; }
    stop.remove(); log(name, file.size, 'Sent', status, Math.round((Date.now() - began) / 1000));
  });
}
async function upload(file, path, bar, note, signal) {
  signal.throwIfAborted(); note.textContent = 'Preparing';
  const init = () => api('/api/upload/init', { path, size: file.size, mtime: file.lastModified }, { signal });
  let { id, offset, chunk } = await init(), pos = 0, sent = 0; const hash = await hashwasm.createSHA256(), began = Date.now(); hash.init();
  while (pos < file.size) {
    signal.throwIfAborted();
    const stop = Math.min(file.size, pos + chunk, pos < offset ? offset : Infinity), buf = new Uint8Array(await file.slice(pos, stop).arrayBuffer());
    if (pos >= offset) {
      for (let tries = 0; ; tries++) {
        try { await api(`/api/upload/${id}?offset=${pos}`, null, { method: 'PUT', body: buf, signal }); break; }
        catch (e) {
          if (signal.aborted || tries > 4 || e.status === 401) throw e;
          note.textContent = 'Reconnecting'; await new Promise(r => setTimeout(r, 2000));
          const now = await init().catch(() => null); if (now?.offset === stop) break;
          if (now && now.offset !== pos) throw e;
        }
      }
      sent += buf.length;
    }
    hash.update(buf); pos = stop; bar.value = pos;
    const speed = sent / ((Date.now() - began) / 1000 || 1);
    note.textContent = pos <= offset ? 'Checking the part already sent' : `${size(pos)} of ${size(file.size)}, ${size(speed)}/s, about ${Math.ceil((file.size - pos) / speed)} s left`;
  }
  note.textContent = 'Verifying'; await api(`/api/upload/${id}/done`, { sha256: hash.digest('hex') }, { signal });
}
let items = [];
async function refresh() {
  try {
    const s = await api('/api/state'); role = s.role; online = !!s.online; const se = s.session, pc = role === 'pc';
    connected = se?.state === 'active'; hasSession = !!se; items = s.items;
    $('link').className = connected ? 'on' : '';
    $('status').textContent = connected ? `Connected to ${pc ? se.device + ' at ' + se.ip : 'your PC'}` : se ? 'Waiting for approval' : 'Not connected';
    $('pair').hidden = !pc || !!se; $('wait').hidden = se?.state !== 'pending'; $('share').hidden = !connected; $('start').hidden = !(online && !pc && !se); $('access').hidden = !s.needCode;
    if (online) { $('ips').closest('p').hidden = true; $('pair').querySelector('p').textContent = 'Scan the code with your phone camera. The phone can be on any network.'; document.querySelector('.warn').textContent = 'Files pass through this server over HTTPS and are deleted when the session ends. Only share files you are comfortable sending through a server.'; }
    if (pc) {
      const list = s.ips.map(i => i.address).join();
      if (list !== shown) { shown = list; $('qrbox').hidden = true; $('ips').replaceChildren(...s.ips.map(i => new Option(`${i.name}: ${i.address}`, i.address))); }
      $('where').textContent = s.folder ? 'Files from your phone are saved in ' + s.folder : '';
      $('remotel').hidden = !s.pub; const h = s.hs;
      $('hs').textContent = h.state === 'on' ? `Hotspot is on. Network: ${h.ssid}   Password: ${h.pass}` : h.state === 'starting' ? 'Turning on the hotspot…' : h.state === 'error' ? h.error : '';
    }
    if (se?.state === 'pending') { $('qrbox').hidden = true; $('code').textContent = se.code; $('waittext').textContent = pc ? `${se.device} (${se.ip}) wants to join. Does it show this code?` : 'Approve this phone on your PC. Code:'; $('approve').hidden = $('reject').hidden = !pc; }
    if (connected) { const t = Math.max(0, Math.floor(se.left / 1000)); $('left').textContent = `Session ends in ${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; }
    else if (!pc && !se) $('status').textContent = online ? 'Not connected. Scan the other device’s QR code, or start sharing below.' : 'Not connected. Scan a new QR code on your PC.';
    const got = items.filter(i => i.from !== role), key = got.map(i => i.id).join();
    $('empty').hidden = got.length > 0; $('zip').hidden = !got.length;
    if ($('inbox').dataset.key !== key) {
      $('inbox').dataset.key = key; $('inbox').replaceChildren(...got.map(i => {
        const li = el('li', ''), a = el('a', i.path); a.href = '/api/file/' + i.id; a.download = '';
        a.onclick = () => log(i.path, i.size, 'Received', pc ? 'Verified' : 'Download started, not verified');
        li.append(a, el('small', size(i.size))); return li;
      }));
    }
  } catch (e) { $('status').textContent = e.message; }
  setTimeout(refresh, 1500);
}
const act = (id, fn) => $(id).onclick = () => { fail(''); fn().catch(e => fail(e.message)); };
let flow = 0; const sleep = ms => new Promise(r => setTimeout(r, ms));
function draw(src, title, note, url = '') { $('qrtitle').textContent = title; $('qr').hidden = !src; if (src) $('qr').src = src; $('qrnote').textContent = note; $('url').textContent = url; $('qrbox').hidden = false; }
// One QR at a time. First try the normal network (same Wi-Fi). If no phone joins in 30 s, or the user taps the button, switch to the PC hotspot.
async function sameWifi(id) {
  const r = await api('/api/pair', { ip: $('ips').value, remote: $('remoteurl').value.trim() || undefined }), tunnel = r.link.startsWith('https:');
  draw(r.qr, 'Scan to open ShareFlow', tunnel ? (online ? 'Scan with your phone camera. The phone can be on any network.' : 'This code uses your Cloudflare tunnel.') : 'Both devices must be on the same Wi-Fi. If the phone has not connected in 30 seconds, ShareFlow switches to the PC hotspot.', r.link.split('#')[0]);
  $('switch').hidden = tunnel; if (tunnel) return;
  await sleep(30000); if (id === flow && !hasSession) await hotspotFlow(id);
}
async function hotspotFlow(id) {
  $('switch').hidden = true; draw(null, 'Turning on the PC hotspot…', 'Please wait a few seconds.');
  await api('/api/hotspot', { on: true });
  for (; ;) { const s = await api('/api/state'); if (id !== flow) return; if (s.hs.state === 'on') break; if (s.hs.state === 'error') throw new Error(s.hs.error); await sleep(1000); }
  const r = await api('/api/pair', { hotspot: true });
  draw(r.wifi, 'Step 1 of 2: join the PC hotspot', 'Scan with your phone camera and tap Connect. This screen continues by itself when the phone has joined.', 'Network: ' + r.ssid);
  for (; ;) { if (id !== flow || hasSession) return; if ((await api('/api/hotspot', { status: true })).clients > 0) break; await sleep(3000); }
  const r2 = await api('/api/pair', { hotspot: true });
  draw(r2.qr, 'Step 2 of 2: open ShareFlow', 'The phone is on the hotspot. Scan this code to open ShareFlow.', r2.link.split('#')[0]);
}
act('newqr', () => { const id = ++flow; return sameWifi(id).catch(e => { throw e; }); });
act('room', () => api('/api/room', { code: $('access').value }));
act('switch', () => hotspotFlow(++flow));
act('approve', () => api('/api/approve', {})); act('reject', () => api('/api/disconnect', {})); act('end', () => api('/api/disconnect', {}));
for (const id of ['files', 'dir']) $(id).onchange = e => { [...e.target.files].forEach(add); e.target.value = ''; };
$('drop').ondragover = e => e.preventDefault();
$('drop').ondrop = e => { e.preventDefault(); for (const i of e.dataTransfer.items) { if (i.webkitGetAsEntry?.()?.isDirectory) fail('To send a folder, use Choose folder.'); else { const f = i.getAsFile(); if (f) add(f); } } };
$('check').onchange = async e => {
  const f = e.target.files[0]; if (!f) return; const h = await hashwasm.createSHA256(); h.init();
  for (let p = 0; p < f.size; p += 4194304)h.update(new Uint8Array(await f.slice(p, p + 4194304).arrayBuffer()));
  const sum = h.digest('hex'), hit = items.find(i => i.from !== role && i.sha === sum);
  if (hit) log(hit.path, hit.size, 'Received', 'Verified'); alert(hit ? 'Verified: the file matches.' : 'No match. Download the file again.');
};
$('filter').onchange = history_; $('clear').onclick = () => { try { localStorage.removeItem('sf-history'); } catch { } history_(); };
const hp = new URLSearchParams(location.hash.slice(1)), token = hp.get('t'), room = hp.get('r');
if (token) { history.replaceState(null, '', '/'); api('/api/join' + (room ? '?room=' + encodeURIComponent(room) : ''), { token }).catch(e => fail(e.message)); }
history_(); refresh();
