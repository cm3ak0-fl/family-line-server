'use strict';
/*
  Family Line - server
  ------------------------------------------------------------------
  One small Node process. No dependencies, no external services.
  Run:   node server.js
  Env:   PORT, ROOM_CODE, OWNER_KEY, DATA_DIR, MAX_FILE_MB, TURN_URL...

  It does four things:
   1. keeps a WebSocket open to every phone (presence)
   2. passes control messages between the owner and the members
   3. relays camera frames and audio between them
   4. stores shared files and hands them back out

  Nothing here talks to Google, Firebase or any other account-based
  service. There is no WebRTC: camera frames and audio go through this
  process, so no STUN or TURN is involved and the two phones may sit on
  completely different networks.
*/

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------- config ----------
const PORT = Number(process.env.PORT || 8787);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const MAX_FILE = Math.max(1, Number(process.env.MAX_FILE_MB || 50)) * 1024 * 1024;
const ROOM_CODE = (process.env.ROOM_CODE || randomCode()).trim().toUpperCase();
const OWNER_KEY = (process.env.OWNER_KEY || randomKey()).trim();
const PING_MS = 20000;
const DEAD_MS = 70000;

// People paste invisible characters with Arabic keyboards and links. Strip them
// before comparing a room code or a key, or a correct value looks wrong.
const INVISIBLE = /[\u00A0\u061C\u115F\u1160\u1680\u180E\u2000-\u200F\u202A-\u202E\u205F-\u2064\u2066-\u206F\u3000\uFEFF]/g;
function norm(v) {
  return String(v == null ? '' : v).replace(INVISIBLE, '').replace(/\s+/g, '').trim();
}

function randomCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += abc[crypto.randomInt(abc.length)];
  return s;
}
function randomKey() { return crypto.randomBytes(18).toString('base64url'); }

const FILE_INDEX = path.join(DATA_DIR, 'files.json');
fs.mkdirSync(path.join(DATA_DIR, 'files'), { recursive: true });

// ---------- state ----------
/** deviceId -> { socket, name, camera, consent, lastSeen, role } */
const members = new Map();
/** deviceId -> { socket, name } */
const owners = new Map();
/** fileId -> { id, name, size, from, at, mime, path } */
const files = new Map();
/** ws -> { role, deviceId, name } */
const clients = new Map();
/** targetDeviceId -> Set<ws>  (who wants this device's media) */
const subs = new Map();

loadFileIndex();

function loadFileIndex() {
  try {
    const arr = JSON.parse(fs.readFileSync(FILE_INDEX, 'utf8'));
    for (const f of arr) {
      if (fs.existsSync(f.path)) files.set(f.id, f);
    }
  } catch (e) { /* first run */ }
}
let saveTimer = null;
function saveFileIndex() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const arr = [...files.values()];
    fs.writeFile(FILE_INDEX, JSON.stringify(arr), () => {});
  }, 500);
}

// ---------- http ----------
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/') return statusPage(res);
    if (u.pathname === '/health') return json(res, 200, { ok: true, members: members.size, owners: owners.size });
    if (u.pathname === '/upload' && req.method === 'POST') return upload(req, res, u);
    if (u.pathname === '/files' && req.method === 'GET') return listFiles(res, u);
    if (u.pathname.startsWith('/file/') && req.method === 'GET') return download(res, u);
  } catch (e) {
    return json(res, 500, { error: 'server' });
  }
  json(res, 404, { error: 'not found' });
});

function json(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': b.length });
  res.end(b);
}

function statusPage(res) {
  const html = `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>خط العيلة</title>
<style>body{font-family:system-ui,sans-serif;background:#101418;color:#e8eef4;display:flex;
align-items:center;justify-content:center;height:100vh;margin:0;text-align:center}
div{max-width:22rem;padding:1.5rem}b{color:#5ad1a0}</style>
<div><h1>خط العيلة</h1><p>الخادم شغّال.</p><p><b>${members.size}</b> موصّلين دلوقتي.</p>
<p style="opacity:.6;font-size:.85rem">دي صفحة الحالة بس. التطبيقات هي اللي بتوصل بالكود.</p></div></html>`;
  const b = Buffer.from(html);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': b.length });
  res.end(b);
}

// ---------- auth for http ----------
function httpAllowed(u) {
  const room = norm(u.searchParams.get('room')).toUpperCase();
  const key = norm(u.searchParams.get('key'));
  if (room !== ROOM_CODE) return false;
  return key === OWNER_KEY || key === ROOM_CODE;
}

function upload(req, res, u) {
  if (!httpAllowed(u)) return json(res, 403, { error: 'forbidden' });
  const rawName = (u.searchParams.get('name') || 'file').trim().slice(0, 120);
  const safeName = rawName.replace(/[\/\\\u0000-\u001f]/g, '_') || 'file';
  const from = (u.searchParams.get('from') || '').slice(0, 60);
  const id = crypto.randomBytes(9).toString('hex');
  const dest = path.join(DATA_DIR, 'files', id + '.bin');
  const out = fs.createWriteStream(dest);
  let size = 0;
  let aborted = false;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (!aborted) out.write(chunk);
    if (size > MAX_FILE && !aborted) {
      aborted = true;
      out.destroy();
      try { fs.unlinkSync(dest); } catch (e) {}
      json(res, 413, { error: 'too large', max_mb: MAX_FILE / 1048576 });
      req.destroy();
    }
  });
  req.on('end', () => {
    if (aborted) return;
    out.end(() => {
      if (size === 0) { try { fs.unlinkSync(dest); } catch (e) {} return json(res, 400, { error: 'empty' }); }
      const meta = { id, name: safeName, size, from, at: Date.now(), mime: req.headers['content-type'] || 'application/octet-stream', path: dest };
      files.set(id, meta);
      saveFileIndex();
      const pub = { id, name: meta.name, size, from, at: meta.at, mime: meta.mime };
      broadcast({ t: 'file-new', file: pub }, null);
      json(res, 200, pub);
    });
  });
  req.on('error', () => { aborted = true; try { fs.unlinkSync(dest); } catch (e) {} });
}

function listFiles(res, u) {
  if (!httpAllowed(u)) return json(res, 403, { error: 'forbidden' });
  const arr = [...files.values()]
    .sort((a, b) => b.at - a.at)
    .map(({ id, name, size, from, at, mime }) => ({ id, name, size, from, at, mime }));
  json(res, 200, { files: arr });
}

function download(res, u) {
  if (!httpAllowed(u)) return json(res, 403, { error: 'forbidden' });
  const id = u.pathname.slice('/file/'.length);
  const f = files.get(id);
  if (!f || !fs.existsSync(f.path)) return json(res, 404, { error: 'not found' });
  const stat = fs.statSync(f.path);
  res.writeHead(200, {
    'content-type': f.mime || 'application/octet-stream',
    'content-length': stat.size,
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
  });
  fs.createReadStream(f.path).pipe(res);
}

// ---------- websocket ----------
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  socket.setNoDelay(true);
  attach(socket);
});

function attach(socket) {
  const state = { buf: Buffer.alloc(0), last: Date.now(), authed: false, helloTimer: null, dead: false };
  clients.set(socket, { role: null, deviceId: null, name: null, started: Date.now() });
  state.helloTimer = setTimeout(() => {
    if (state.authed) return;
    console.log('hello refused  field=hello  reason=no hello within 10s');
    sendText(socket, { t: 'error', code: 'hello', field: 'hello', message: 'no hello message arrived within 10 seconds' });
    setTimeout(() => drop(socket, 1008, 'no hello'), 120);
  }, 10000);

  socket.on('data', (chunk) => {
    state.last = Date.now();
    state.buf = state.buf.length ? Buffer.concat([state.buf, chunk]) : chunk;
    let frame;
    while ((frame = readFrame(state.buf))) {
      state.buf = state.buf.subarray(frame.total);
      onFrame(socket, state, frame);
      if (state.dead) return;
    }
    if (state.buf.length > 8 * 1024 * 1024) drop(socket, 1009, 'too big');
  });
  socket.on('error', () => cleanup(socket));
  socket.on('close', () => cleanup(socket));
  // An upgraded socket does not close on its own when the phone drops off the
  // network without a close frame; end it so cleanup runs and the owner sees
  // the member go offline straight away.
  socket.on('end', () => {
    try { socket.end(); } catch (e) {}
    cleanup(socket);
  });

  const hb = setInterval(() => {
    if (state.dead) return clearInterval(hb);
    if (Date.now() - state.last > DEAD_MS) { drop(socket, 1001, 'timeout'); return clearInterval(hb); }
    sendRaw(socket, 0x9, Buffer.alloc(0));
  }, PING_MS);
  socket.on('close', () => clearInterval(hb));
}

function readFrame(buf) {
  if (buf.length < 2) return null;
  const b0 = buf[0], b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < off + 2) return null;
    len = buf.readUInt16BE(off); off += 2;
  } else if (len === 127) {
    if (buf.length < off + 8) return null;
    const hi = buf.readUInt32BE(off), lo = buf.readUInt32BE(off + 4);
    if (hi !== 0) return null;
    len = lo; off += 8;
  }
  let mask = null;
  if (masked) {
    if (buf.length < off + 4) return null;
    mask = buf.subarray(off, off + 4); off += 4;
  }
  if (buf.length < off + len) return null;
  const payload = Buffer.from(buf.subarray(off, off + len));
  if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
  return { fin, opcode, payload, total: off + len };
}

function onFrame(socket, state, frame) {
  if (frame.opcode === 0x8) {
    const cc = clients.get(socket);
    const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 0;
    const why = frame.payload.length > 2 ? frame.payload.subarray(2).toString('utf8') : '';
    console.log('client sent close  code=' + code + '  reason=' + (why || '-') + '  role=' + ((cc && cc.role) || 'none') + '  device=' + ((cc && cc.deviceId) || '-'));
    drop(socket, 1000, 'bye');
    return;
  }
  if (frame.opcode === 0x9) { sendRaw(socket, 0xa, frame.payload); return; }
  if (frame.opcode === 0xa) return;
  if (frame.opcode === 0x1) {
    let msg;
    try { msg = JSON.parse(frame.payload.toString('utf8')); } catch (e) { return; }
    onText(socket, state, msg);
    return;
  }
  if (frame.opcode === 0x2) onBinary(socket, frame.payload);
}

function sendRaw(socket, opcode, payload) {
  if (socket.destroyed) return;
  const len = payload.length;
  let head;
  if (len < 126) { head = Buffer.alloc(2); head[1] = len; }
  else if (len < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[1] = 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(len, 6); }
  head[0] = 0x80 | opcode;
  try { socket.write(Buffer.concat([head, payload])); } catch (e) { /* closed */ }
}

function sendText(socket, obj) { sendRaw(socket, 0x1, Buffer.from(JSON.stringify(obj), 'utf8')); }

function drop(socket, code, reason) {
  const s = clients.get(socket);
  if (s) s.closed = true;
  const body = Buffer.alloc(2 + Buffer.byteLength(reason || ''));
  body.writeUInt16BE(code, 0);
  body.write(reason || '', 2);
  sendRaw(socket, 0x8, body);
  setTimeout(() => socket.destroy(), 50);
  cleanup(socket);
}

function cleanup(socket) {
  const c = clients.get(socket);
  clients.delete(socket);
  if (!c) return;
  console.log('closed  role=' + (c.role || 'none') + '  device=' + (c.deviceId || '-') + '  life=' + Math.round((Date.now() - (c.started || Date.now())) / 1000) + 's');
  if (c.role === 'member' && c.deviceId) {
    const m = members.get(c.deviceId);
    if (m && m.socket === socket) {
      members.delete(c.deviceId);
      broadcastToOwners({ t: 'member-offline', id: c.deviceId, name: c.name });
      sendMembers();
    }
  }
  if (c.role === 'owner' && c.deviceId) {
    // Only drop the entry if this socket is still the owner's live one: an old
    // socket closing must not unregister the new connection.
    const o = owners.get(c.deviceId);
    if (o && o.socket === socket) owners.delete(c.deviceId);
  }
  for (const [target, set] of subs) { set.delete(socket); if (!set.size) subs.delete(target); }
}

// ---------- protocol ----------
function onText(socket, state, m) {
  const c = clients.get(socket);
  if (!c) return;

  if (m.t === 'hello') {
    if (state.authed) return;
    const room = norm(m.room).toUpperCase();
    const role = m.role === 'owner' ? 'owner' : (m.role === 'member' ? 'member' : '');
    if (!role) return reject(socket, 'role', { got: String(m.role || ''), room: room });
    if (room !== ROOM_CODE) return reject(socket, 'room', { role: role, got: room });
    const deviceId = norm(m.deviceId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    if (!deviceId) return reject(socket, 'device');
    const name = String(m.name || '').slice(0, 40) || (role === 'owner' ? 'صاحب الحساب' : 'فرد');

    if (role === 'owner' && norm(m.key) !== OWNER_KEY) return reject(socket, 'key', { role: role, room: room, deviceId: deviceId, keyLen: String(m.key == null ? '' : m.key).length, keyHead: String(m.key == null ? '' : m.key).slice(0, 8) });
    if (role === 'member' && norm(m.key).toUpperCase() !== ROOM_CODE) return reject(socket, 'code', { role: role, room: room, deviceId: deviceId, keyLen: String(m.key == null ? '' : m.key).length, keyHead: String(m.key == null ? '' : m.key).slice(0, 8) });

    state.authed = true;
    clearTimeout(state.helloTimer);
    console.log('hello ok  role=' + role + '  room=' + room + '  device=' + deviceId + '  nameLen=' + String(m.name || '').length + '  name=' + name);
    c.role = role; c.deviceId = deviceId; c.name = name;

    if (role === 'member') {
      const old = members.get(deviceId);
      if (old && old.socket !== socket) { try { old.socket.destroy(); } catch (e) {} }
      members.set(deviceId, { socket, name, deviceId, camera: 'off', consent: 'ask', lastSeen: Date.now() });
    } else {
      // Same rule as a member: one live socket per device. A reconnect from the
      // same phone replaces the old socket instead of leaving it orphaned.
      const old = owners.get(deviceId);
      if (old && old.socket !== socket) { try { old.socket.destroy(); } catch (e) {} }
      owners.set(deviceId, { socket, name });
    }

    sendText(socket, {
      t: 'hello-ok',
      role, name, deviceId,
      room: ROOM_CODE,
      maxFileMb: MAX_FILE / 1048576,
      serverTime: Date.now(),
    });
    if (role === 'owner') { sendMembers(socket); sendFiles(socket); }
    else { sendMembers(); }
    return;
  }

  if (!state.authed) return drop(socket, 1008, 'auth');

  const isOwner = c.role === 'owner';
  const isMember = c.role === 'member';

  switch (m.t) {
    case 'presence': {
      if (!isMember) return;
      const mem = members.get(c.deviceId);
      if (!mem) return;
      if (m.camera === 'on' || m.camera === 'off') mem.camera = m.camera;
      if (m.consent === 'ask' || m.consent === 'always') mem.consent = m.consent;
      mem.lastSeen = Date.now();
      sendMembers();
      return;
    }
    case 'consent-mode': {
      // Only the member can change this, for their own device.
      if (!isMember) return deny(socket, 'consent-mode');
      const mem = members.get(c.deviceId);
      if (!mem) return;
      mem.consent = (m.mode === 'always') ? 'always' : 'ask';
      sendMembers();
      return;
    }
    case 'camera-request': {
      if (!isOwner) return deny(socket, 'camera-request');
      const target = members.get(String(m.to || ''));
      if (!target) { logRelay('camera-request', 'owner:' + c.deviceId, 'member:' + String(m.to || ''), 'target-offline'); return sendText(socket, { t: 'error', code: 'offline', about: 'camera-request' }); }
      logRelay('camera-request', 'owner:' + c.deviceId, 'member:' + target.deviceId, 'forwarded');
      sendText(target.socket, { t: 'camera-request', from: c.name, fromId: c.deviceId, at: Date.now() });
      return;
    }
    case 'camera-response': {
      if (!isMember) return deny(socket, 'camera-response');
      const owner = owners.get(String(m.to || ''));
      logRelay('camera-response', 'member:' + c.deviceId, 'owner:' + String(m.to || ''), 'accept=' + !!m.accept + ' delivered=' + !!owner);
      if (owner) sendText(owner.socket, { t: 'camera-response', from: c.name, fromId: c.deviceId, accept: !!m.accept });
      return;
    }
    case 'camera-open': {
      if (!isOwner) return deny(socket, 'camera-open');
      const target = members.get(String(m.to || ''));
      if (!target) { logRelay('camera-open', 'owner:' + c.deviceId, 'member:' + String(m.to || ''), 'target-offline'); return sendText(socket, { t: 'error', code: 'offline', about: 'camera-open' }); }
      const facing = m.facing === 'front' ? 'front' : 'back';
      logRelay('camera-open', 'owner:' + c.deviceId, 'member:' + target.deviceId, 'facing=' + facing);
      sendText(target.socket, { t: 'camera-open', from: c.name, fromId: c.deviceId, facing });
      return;
    }
    case 'camera-facing': {
      if (!isOwner) return deny(socket, 'camera-facing');
      const target = members.get(String(m.to || ''));
      if (!target) return;
      logRelay('camera-facing', 'owner:' + c.deviceId, 'member:' + target.deviceId, 'facing=' + (m.facing === 'front' ? 'front' : 'back'));
      sendText(target.socket, { t: 'camera-facing', facing: m.facing === 'front' ? 'front' : 'back' });
      return;
    }
    case 'camera-close': {
      if (!isOwner) return deny(socket, 'camera-close');
      const target = members.get(String(m.to || ''));
      if (!target) return;
      logRelay('camera-close', 'owner:' + c.deviceId, 'member:' + target.deviceId, 'forwarded');
      sendText(target.socket, { t: 'camera-close' });
      return;
    }
    case 'camera-state': {
      if (!isMember) return deny(socket, 'camera-state');
      const mem = members.get(c.deviceId);
      if (mem) { mem.camera = m.camera === 'on' ? 'on' : 'off'; mem.lastSeen = Date.now(); }
      logRelay('camera-state', 'member:' + c.deviceId, 'owners', 'camera=' + (m.camera === 'on' ? 'on' : 'off'));
      sendMembers();
      return;
    }
    case 'camera-ended': {
      // Member ended it, or the owner did. Tell the other side.
      logRelay('camera-ended', (isMember ? 'member:' : 'owner:') + c.deviceId, String(m.to || 'owners'), '');
      if (isMember) {
        const mem = members.get(c.deviceId);
        if (mem) mem.camera = 'off';
        for (const o of owners.values()) sendText(o.socket, { t: 'camera-ended', fromId: c.deviceId, by: 'member' });
        sendMembers();
      } else if (isOwner) {
        const target = members.get(String(m.to || ''));
        if (target) sendText(target.socket, { t: 'camera-close', by: 'owner' });
        for (const o of owners.values()) if (o.socket !== socket) sendText(o.socket, { t: 'camera-ended', fromId: String(m.to || ''), by: 'owner' });
      }
      return;
    }
    case 'ring': {
      if (!isOwner) return deny(socket, 'ring');
      const target = members.get(String(m.to || ''));
      if (!target) { logRelay('ring', 'owner:' + c.deviceId, 'member:' + String(m.to || ''), 'target-offline'); return sendText(socket, { t: 'error', code: 'offline', about: 'ring' }); }
      logRelay('ring', 'owner:' + c.deviceId, 'member:' + target.deviceId, 'forwarded');
      sendText(target.socket, { t: 'ring', from: c.name, fromId: c.deviceId, text: String(m.text || '').slice(0, 200), at: Date.now() });
      sendText(socket, { t: 'ring-sent', to: String(m.to || '') });
      return;
    }
    case 'ring-ack': {
      if (!isMember) return;
      logRelay('ring-ack', 'member:' + c.deviceId, 'owners', '');
      for (const o of owners.values()) sendText(o.socket, { t: 'ring-ack', fromId: c.deviceId, from: c.name, at: Date.now() });
      return;
    }
    case 'sub': {
      const targetId = String(m.target || '');
      if (!targetId) return;
      // An owner may watch a member; a member may watch an owner only during a call.
      const allowed = isOwner ? members.has(targetId) : owners.has(targetId);
      if (!allowed) return deny(socket, 'sub');
      let set = subs.get(targetId);
      if (!set) { set = new Set(); subs.set(targetId, set); }
      if (m.on === false) set.delete(socket); else set.add(socket);
      logRelay('sub', c.role + ':' + c.deviceId, 'target:' + targetId, 'on=' + (m.on !== false) + ' allowed=' + allowed + ' watchers=' + set.size);
      return;
    }
    case 'ping': sendText(socket, { t: 'pong', at: Date.now() }); return;
    default: return;
  }
}

/** Tell the client which field failed, then close. */
const REJECT_TEXT = {
  role: 'role must be "owner" or "member"',
  room: 'room code does not match this server',
  device: 'deviceId is missing or empty',
  key: 'owner key does not match',
  code: 'member key must be the room code',
};
function reject(socket, field, info) {
  console.log('hello refused  field=' + field + (info ? '  ' + JSON.stringify(info) : ''));
  sendText(socket, { t: 'error', code: 'hello', field: field, message: REJECT_TEXT[field] || field });
  const s = clients.get(socket);
  if (s) s.closed = true;
  // Close reason is the bare field name, which is what the apps read.
  const reason = field;
  const body = Buffer.alloc(2 + Buffer.byteLength(reason));
  body.writeUInt16BE(1008, 0);
  body.write(reason, 2);
  sendRaw(socket, 0x8, body);
  setTimeout(() => { try { socket.destroy(); } catch (e) {} cleanup(socket); }, 250);
}

// Diagnostics: one line per relayed control message, and a 5-second summary of
// media frames per sender, so the dashboard log shows what actually moved.
function logRelay(kind, from, to, extra) {
  console.log('relay  ' + kind + '  from=' + (from || '-') + '  to=' + (to || '-') + (extra ? '  ' + extra : ''));
}
const frameStats = new Map();
setInterval(() => {
  for (const [id, s] of frameStats) {
    console.log('frames  from=' + id + '  type=' + s.type + '  count=' + s.n + '  receivers=' + s.recv);
  }
  frameStats.clear();
}, 5000);

function deny(socket, about) { sendText(socket, { t: 'error', code: 'forbidden', about }); }

function onBinary(socket, payload) {
  const c = clients.get(socket);
  if (!c || !c.deviceId) return;
  if (payload.length < 7) return;
  const type = payload[0];
  const idLen = payload.readUInt16BE(1);
  if (payload.length < 3 + idLen) return;
  const id = payload.subarray(3, 3 + idLen).toString('utf8');
  if (id !== c.deviceId) return; // no spoofing another device's frames
  const set = subs.get(c.deviceId);
  const st = frameStats.get(c.deviceId) || { n: 0, type: type, recv: 0 };
  st.n++; st.type = type; st.recv = set ? set.size : 0;
  frameStats.set(c.deviceId, st);
  if (!set || !set.size) return;
  for (const ws of set) if (ws !== socket && !ws.destroyed) sendRaw(ws, 0x2, payload);
}

function memberList() {
  return [...members.values()].map((m) => ({
    id: m.deviceId, name: m.name, online: true, camera: m.camera, consent: m.consent,
  }));
}

function sendMembers(only) {
  const msg = { t: 'members', list: memberList() };
  const targets = only ? [only] : [...owners.values()].map((o) => o.socket);
  for (const s of targets) sendText(s, msg);
}

function sendFiles(socket) {
  const arr = [...files.values()].sort((a, b) => b.at - a.at)
    .map(({ id, name, size, from, at, mime }) => ({ id, name, size, from, at, mime }));
  sendText(socket, { t: 'files', files: arr });
}

function broadcastToOwners(obj) { for (const o of owners.values()) sendText(o.socket, obj); }
function broadcast(obj, except) {
  for (const [ws, c] of clients) if (ws !== except && c.deviceId) sendText(ws, obj);
}

// ---------- start ----------
server.listen(PORT, () => {
  console.log('');
  console.log('  خط العيلة - Family Line server');
  console.log('  ------------------------------------------');
  console.log('  listening        http://0.0.0.0:' + PORT);
  console.log('  room code        ' + ROOM_CODE);
  console.log('  owner key        ' + OWNER_KEY);
  console.log('  files            ' + path.join(DATA_DIR, 'files'));
  console.log('  max file size    ' + (MAX_FILE / 1048576) + ' MB');
  console.log('');
  console.log('  Give the room code to the family phones.');
  console.log('  The owner key goes into your own app only.');
  console.log('');
});

process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
