#!/usr/bin/env node
/* =========================================================
   老师模拟战 · 联机服务器（零依赖）
   - 静态文件服务
   - 手写 WebSocket
   - 2 人房间 / 单人练习（AI）/ 服务端权威自动战斗
   ========================================================= */
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const E = require('./engine.js');

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const SPEED = Math.max(1, Number(process.env.TC_SPEED) || 1);
const BATTLE_RESULT_HOLD_MS = Math.max(300, Math.round((Number(process.env.TC_BATTLE_HOLD_MS) || 2600) / SPEED));
const RECONNECT_MS = 20000;
const FIRST_PREP_MS = 120000;
const PREP_MS = 120000;
const BAN_STEP_MS = 20000;
const MAX_MSG = 4 * 1024 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
// 跨网联机中继：软件版启动器会设置 TEACHER_RELAY=1，此时双方软件通过公共 MQTT 中继转发消息，
// 不需要任何公网网址或端口映射；网页部署模式不设置该变量，保持原来的同网直连行为。
const RELAY = process.env.TEACHER_RELAY === '1' || process.argv.includes('--relay');
const RELAY_URL = process.env.TEACHER_RELAY_URL || 'wss://broker.emqx.io:8084/mqtt';
const RELAY_PREFIX = process.env.TEACHER_RELAY_PREFIX || 'tac-6c1e4a9b7d2f/v1';
let Relay = null;
if (RELAY) { Relay = require('./relay.js').Relay; }
let relay = null;
const remotePeers = new Map();        // 房主端：clientId -> RelayPeer（代表远端访客）
const localGuestPeers = new Map();    // 访客端：clientId -> 本地浏览器连接（Peer/PollPeer）
const localGuestSessions = new Map(); // 访客端：clientId -> 远端对局会话
const localGuestByKey = new Map();    // 访客端：roomCode:token -> clientId

const STATIC = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/style.css': 'style.css',
  '/game.js': 'game.js',
  '/engine.js': 'engine.js',
  '/manifest.webmanifest': 'manifest.webmanifest',
  '/sw.js': 'sw.js',
  '/icons/icon-192.png': 'icons/icon-192.png',
  '/icons/icon-512.png': 'icons/icon-512.png',
  '/icons/icon-maskable-512.png': 'icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png': 'icons/apple-touch-icon.png'
};
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png'
};
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; manifest-src 'self'; worker-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
};

const rooms = new Map();
const clients = new Map();
let idCounter = 0;
let uidCounter = 0;

function newId() { idCounter += 1; return 'c' + idCounter.toString(36) + crypto.randomBytes(2).toString('hex'); }
function newUid() { uidCounter += 1; return 'u' + uidCounter.toString(36); }
function newToken() { return crypto.randomBytes(12).toString('hex'); }
function log(msg) { console.log('[' + new Date().toTimeString().slice(0, 8) + '] ' + msg); }

function cleanName(raw) {
  let s = String(raw == null ? '' : raw).replace(/<[^>]*>/g, '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim();
  if (!s) s = '同学';
  return Array.from(s).slice(0, 12).join('');
}
function newRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let t = 0; t < 500; t++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
    if (!rooms.has(code)) return code;
  }
  return 'R' + Date.now().toString(36).slice(-3).toUpperCase();
}

// ---------------- WebSocket ----------------
function encodeFrame(payload, opcode) {
  const len = payload.length;
  let head;
  if (len < 126) { head = Buffer.allocUnsafe(2); head[1] = len; }
  else if (len < 65536) { head = Buffer.allocUnsafe(4); head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.allocUnsafe(10); head[1] = 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(len, 6); }
  head[0] = 0x80 | (opcode || 0x1);
  return Buffer.concat([head, payload]);
}

class Peer {
  constructor(socket, req) {
    this.socket = socket;
    this.id = newId();
    this.room = null;
    this.player = null;
    this.buf = Buffer.alloc(0);
    this.frag = [];
    this.alive = true;
    this.closed = false;
    this.remote = null;
    this.lastMsgAt = Date.now();
    socket.on('data', (d) => this.onData(d));
    socket.on('error', () => this.terminate());
    socket.on('close', () => this.destroy());
    socket.setTimeout(0);
    socket.setNoDelay(true);
  }
  send(obj) {
    if (this.closed) return;
    try { this.socket.write(encodeFrame(Buffer.from(JSON.stringify(obj), 'utf8'), 0x1)); }
    catch (e) { this.terminate(); }
  }
  onData(chunk) {
    this.alive = true; this.lastMsgAt = Date.now();
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0, opcode = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2); off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const hi = this.buf.readUInt32BE(2), lo = this.buf.readUInt32BE(6);
        if (hi !== 0) return this.kill(1009);
        len = lo; off = 10;
      }
      if (!masked) return this.kill(1002);
      if (len > MAX_MSG) return this.kill(1009);
      if (this.buf.length < off + 4 + len) return;
      const mask = this.buf.subarray(off, off + 4); off += 4;
      const payload = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) payload[i] = this.buf[off + i] ^ mask[i & 3];
      this.buf = this.buf.subarray(off + len);
      if (opcode === 0x8) return this.close();
      if (opcode === 0x9) { try { this.socket.write(encodeFrame(payload, 0xA)); } catch (e) { return this.terminate(); } continue; }
      if (opcode === 0xA) continue;
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        this.frag.push(payload);
        let total = 0; for (const f of this.frag) total += f.length;
        if (total > MAX_MSG) return this.kill(1009);
        if (!fin) continue;
        const data = Buffer.concat(this.frag); this.frag = [];
        if (opcode !== 0x2) this.onMessage(data.toString('utf8'));
      }
    }
  }
  onMessage(text) {
    let msg; try { msg = JSON.parse(text); } catch (e) { return; }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    try { handleMessage(this, msg); } catch (err) { console.error('message error', err); }
  }
  kill(code) {
    try { if (!this.closed) this.socket.write(encodeFrame(Buffer.from([((code || 1000) >> 8) & 255, (code || 1000) & 255]), 0x8)); } catch (e) { /* ignore */ }
    this.terminate();
  }
  close() {
    try { if (!this.closed) this.socket.write(encodeFrame(Buffer.alloc(0), 0x8)); } catch (e) { /* ignore */ }
    try { this.socket.end(); } catch (e) { /* ignore */ }
    this.destroy();
  }
  terminate() { try { this.socket.destroy(); } catch (e) { /* ignore */ } this.destroy(); }
  destroy() {
    if (this.closed) return;
    this.closed = true;
    detachPeer(this);
    clients.delete(this.id);
    onLocalPeerClosed(this);
  }
}

// HTTP 长轮询传输（WebSocket 被代理/浏览器拦截时的回退方案）
const pollPeers = new Map();
class PollPeer {
  constructor() {
    this.id = newId();
    this.room = null;
    this.player = null;
    this.remote = null;
    this.closed = false;
    this.queue = [];
    this.waiter = null;
    this.lastSeen = Date.now();
    pollPeers.set(this.id, this);
  }
  send(obj) {
    if (this.closed) return;
    if (this.queue.length > 800) { this.close(); return; }
    this.queue.push(obj);
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(this.drain());
    }
  }
  drain() {
    const q = this.queue;
    this.queue = [];
    return q;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    if (this.waiter) { const w = this.waiter; this.waiter = null; w([]); }
    detachPeer(this);
    pollPeers.delete(this.id);
    onLocalPeerClosed(this);
  }
  terminate() { this.close(); }
  kill() { this.close(); }
}

// 房主端的“远端访客”：对房间逻辑而言与普通 Peer 一样，send() 走 MQTT 中继
class RelayPeer {
  constructor(clientId) {
    this.id = 'r-' + clientId;
    this.clientId = clientId;
    this.room = null;
    this.player = null;
    this.closed = false;
    this.remote = null;
    this.closeTimer = null;
  }
  send(obj) {
    if (this.closed) return;
    if (relay) relay.sendDown(this.clientId, obj);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.closeTimer) { clearTimeout(this.closeTimer); this.closeTimer = null; }
    if (remotePeers.get(this.clientId) === this) remotePeers.delete(this.clientId);
    detachPeer(this);
  }
  terminate() { this.close(); }
  kill() { this.close(); }
}

// ---------------- 房间 / 玩家 ----------------
function makePlayer(slot, name, token, opts) {
  return Object.assign({
    slot, name, token, peer: null, connected: false, bot: false, botTimer: null,
    hp: E.START_HP, gold: E.START_GOLD, level: E.START_LEVEL, xp: 0, streak: 0,
    units: [], shop: [], ready: false, rematch: false, lastIncome: null, freeRefresh: 0,
    shopLocked: false, books: [], equipSelect: null, banPicks: [], banned: []
  }, opts || {});
}
function makeRoom(code, practice, mode) {
  return {
    code, practice, mode: E.normalizeMode(mode), createdAt: Date.now(), lastActivity: Date.now(),
    phase: 'lobby', round: 0, players: [null, null], hostSlot: 0,
    timer: null, deadline: 0, prepMs: 0, battle: null, bp: null, rematchVotes: new Set()
  };
}
function touch(room) { room.lastActivity = Date.now(); }
function clearRoomTimer(room) {
  if (room.timer) { clearTimeout(room.timer); room.timer = null; }
}
function deleteRoom(room, notify) {
  clearRoomTimer(room);
  for (const p of room.players) {
    if (!p) continue;
    if (p.botTimer) { clearTimeout(p.botTimer); p.botTimer = null; }
    if (p.peer) {
      const oldPeer = p.peer;
      if (notify) oldPeer.send({ type: 'closed', reason: notify });
      oldPeer.room = null; oldPeer.player = null; p.peer = null;
      if (oldPeer instanceof RelayPeer) oldPeer.close();
    }
    p.connected = false;
  }
  rooms.delete(room.code);
}

function attachPeer(peer, room, player) {
  if (peer.closeTimer) { clearTimeout(peer.closeTimer); peer.closeTimer = null; }
  peer.room = room;
  peer.player = player;
  player.peer = peer;
  player.connected = true;
  if (player.botTimer) { clearTimeout(player.botTimer); player.botTimer = null; }
  if (player.bot && player.token) player.bot = false;
}

function detachPeer(peer) {
  const room = peer.room;
  const player = peer.player;
  if (!room || !player) return;
  peer.room = null; peer.player = null;
  if (player.peer !== peer) return;
  player.peer = null;
  player.connected = false;
  touch(room);

  if (room.phase === 'lobby') {
    if (player.slot === room.hostSlot) {
      deleteRoom(room, '房主已离开房间');
      return;
    }
    room.players[player.slot] = null;
    if (!room.players.some((p) => p && p.peer)) { deleteRoom(room); return; }
    sendLobby(room);
    return;
  }
  if (room.phase === 'gameover') {
    player.rematch = false;
    sendGameOver(room);
  } else {
    if (room.phase === 'prep') player.ready = false;
    broadcastState(room);
  }
  // 掉线 20 秒后由 AI 接管；重连可夺回控制
  if (!room.practice || true) {
    if (player.botTimer) clearTimeout(player.botTimer);
    player.botTimer = setTimeout(() => {
      player.botTimer = null;
      if (player.connected || !rooms.has(room.code)) return;
      player.bot = true;
      if (room.phase === 'prep') {
        botPrep(room, player);
        player.ready = true;
        broadcastState(room);
        checkReady(room);
      } else if (room.phase === 'ban') {
        autoBotBanIfNeeded(room);
      } else if (room.phase === 'gameover') {
        player.rematch = true;
        checkRematch(room);
      }
      notifyRoom(room, player.name + ' 掉线，已由 AI 托管');
    }, Math.max(1000, RECONNECT_MS / SPEED));
  }
}

function send(peer, obj) { if (peer && !peer.closed) peer.send(obj); }
function notifyRoom(room, text, exceptSlot) {
  for (const p of room.players) {
    if (p && p.peer && p.slot !== exceptSlot) p.peer.send({ type: 'toast', text });
  }
}
function findPlayerByToken(room, token) {
  if (!room || !token) return null;
  return room.players.find((p) => p && p.token === token) || null;
}

// ---------------- 跨网中继（软件版） ----------------
function remoteClientId() { return crypto.randomBytes(12).toString('hex'); }

function getOrCreateRelayPeer(clientId) {
  const found = remotePeers.get(clientId);
  if (found && !found.closed) return found;
  const rp = new RelayPeer(clientId);
  remotePeers.set(clientId, rp);
  if (relay) relay.subscribeUp(clientId);
  return rp;
}

// 房主端：收到任何软件发出的加入/恢复/离开申请；只有自己正好开着对应房间才回应
function handleRelayControl(msg) {
  if (!msg || typeof msg !== 'object') return;
  const type = String(msg.type || '');
  const clientId = String(msg.clientId || '');
  if (!/^[a-f0-9]{16,64}$/.test(clientId)) return;
  const code = String(msg.code || '').trim().toUpperCase();
  if (type === 'leave') {
    const rp = remotePeers.get(clientId);
    if (rp && (!rp.room || rp.room.code === code)) rp.close();
    return;
  }
  if (type !== 'join' && type !== 'resume') return;
  const room = rooms.get(code);
  if (!room || room.practice) return; // 不是本机开的房间就忽略，访客会超时得到提示
  const rp = getOrCreateRelayPeer(clientId);
  if (type === 'join') onJoin(rp, { roomCode: code, name: msg.name });
  else onResume(rp, { roomCode: code, token: String(msg.token || '') });
  if (!rp.room && !rp.closed && !rp.closeTimer) {
    rp.closeTimer = setTimeout(() => { rp.closeTimer = null; if (!rp.room) rp.close(); }, 8000);
  }
}

// 房主端：收到某位远端访客发来的游戏操作
function handleRelayUp(clientId, msg) {
  const rp = remotePeers.get(clientId);
  if (!rp || rp.closed) return;
  try { handleMessage(rp, msg); } catch (e) { console.error('relay message error', e); }
}

// 访客端：收到房主发给自己这个 clientId 的消息，转给本机浏览器
function handleRelayDown(clientId, msg) {
  const s = localGuestSessions.get(clientId);
  if (s) {
    if (s.replyTimer) { clearTimeout(s.replyTimer); s.replyTimer = null; }
    s.established = true;
    if (msg.type === 'welcome' && msg.token && msg.roomCode) {
      s.token = msg.token;
      s.key = String(msg.roomCode).toUpperCase() + ':' + msg.token;
      localGuestByKey.set(s.key, clientId);
    }
  }
  const p = localGuestPeers.get(clientId);
  if (p && !p.closed) p.send(msg);
}

function remoteGuestJoin(peer, code, name) {
  if (!RELAY || !relay) return send(peer, { type: 'error', text: '联机中继未启用' });
  if (peer.remote) remoteGuestLeave(peer, true);
  const clientId = remoteClientId();
  const s = {
    clientId, code, name: cleanName(name), token: null, key: null,
    established: false, peer, replyTimer: null, leaveTimer: null
  };
  localGuestPeers.set(clientId, peer);
  localGuestSessions.set(clientId, s);
  peer.remote = s;
  relay.subscribeDown(clientId);
  relay.sendControl({ type: 'join', clientId, code, name: s.name });
  s.replyTimer = setTimeout(() => {
    s.replyTimer = null;
    if (s.established) return;
    if (peer.remote === s) peer.remote = null;
    if (localGuestPeers.get(clientId) === peer) localGuestPeers.delete(clientId);
    if (localGuestSessions.get(clientId) === s) localGuestSessions.delete(clientId);
    send(peer, { type: 'error', text: '没有找到这个房间，请确认房主已打开游戏并创建了房间，然后再试一次。' });
  }, 6000);
}

function remoteGuestResume(peer, code, token) {
  if (!RELAY || !relay) return send(peer, { type: 'error', text: '联机中继未启用，无法恢复跨网对局' });
  if (peer.remote) remoteGuestLeave(peer, true);
  const key = code + ':' + token;
  let clientId = localGuestByKey.get(key);
  if (!clientId) clientId = remoteClientId();
  const old = localGuestSessions.get(clientId);
  if (old) {
    if (old.replyTimer) { clearTimeout(old.replyTimer); old.replyTimer = null; }
    if (old.leaveTimer) { clearTimeout(old.leaveTimer); old.leaveTimer = null; }
    if (old.peer && old.peer !== peer) old.peer.remote = null;
  }
  const s = {
    clientId, code, token, key,
    established: false, peer, replyTimer: null, leaveTimer: null
  };
  localGuestByKey.set(key, clientId);
  localGuestPeers.set(clientId, peer);
  localGuestSessions.set(clientId, s);
  peer.remote = s;
  relay.subscribeDown(clientId);
  relay.sendControl({ type: 'resume', clientId, code, token });
  s.replyTimer = setTimeout(() => {
    s.replyTimer = null;
    if (s.established) return;
    if (peer.remote === s) peer.remote = null;
    if (localGuestPeers.get(clientId) === peer) localGuestPeers.delete(clientId);
    if (localGuestSessions.get(clientId) === s) localGuestSessions.delete(clientId);
    send(peer, { type: 'error', text: '无法恢复与房主的连接，请重新加入房间' });
  }, 6000);
}

function remoteGuestLeave(peer, notifyHost) {
  const s = peer.remote;
  if (!s) return;
  peer.remote = null;
  if (s.replyTimer) { clearTimeout(s.replyTimer); s.replyTimer = null; }
  if (s.leaveTimer) { clearTimeout(s.leaveTimer); s.leaveTimer = null; }
  if (localGuestPeers.get(s.clientId) === peer) localGuestPeers.delete(s.clientId);
  if (localGuestSessions.get(s.clientId) === s) localGuestSessions.delete(s.clientId);
  if (s.key && localGuestByKey.get(s.key) === s.clientId) localGuestByKey.delete(s.key);
  if (notifyHost && RELAY && relay) relay.sendControl({ type: 'leave', clientId: s.clientId, code: s.code });
}

// 本机浏览器断开时：先保留 15 秒，允许浏览器自动重连后恢复；彻底掉线再通知房主
function onLocalPeerClosed(peer) {
  const s = peer.remote;
  if (!s) return;
  peer.remote = null;
  if (localGuestPeers.get(s.clientId) === peer) localGuestPeers.delete(s.clientId);
  if (!s.established) {
    if (s.replyTimer) { clearTimeout(s.replyTimer); s.replyTimer = null; }
    if (localGuestSessions.get(s.clientId) === s) localGuestSessions.delete(s.clientId);
    if (s.key && localGuestByKey.get(s.key) === s.clientId) localGuestByKey.delete(s.key);
    if (RELAY && relay) relay.sendControl({ type: 'leave', clientId: s.clientId, code: s.code });
    return;
  }
  s.peer = null;
  if (s.leaveTimer) clearTimeout(s.leaveTimer);
  s.leaveTimer = setTimeout(() => {
    s.leaveTimer = null;
    if (localGuestPeers.has(s.clientId)) return;
    if (localGuestSessions.get(s.clientId) === s) {
      localGuestSessions.delete(s.clientId);
      if (s.key && localGuestByKey.get(s.key) === s.clientId) localGuestByKey.delete(s.key);
    }
    if (RELAY && relay) relay.sendControl({ type: 'leave', clientId: s.clientId, code: s.code });
  }, 15000);
}

function initRelay() {
  if (!RELAY) return;
  relay = new Relay({
    url: RELAY_URL,
    prefix: RELAY_PREFIX,
    onControl: handleRelayControl,
    onUp: handleRelayUp,
    onDown: handleRelayDown,
    onStatus: (st) => { if (st === 'open') log('跨网中继已连接，可以创建/加入房间'); }
  });
  relay.start();
  log('跨网中继已启用（双方软件用房间号联机，无需公网网址）');
}

// ---------------- 对外状态 ----------------
function publicPlayer(p) {
  return { slot: p.slot, name: p.name, hp: p.hp, level: p.level, streak: p.streak, connected: !!p.connected, bot: !!p.bot, ready: !!p.ready };
}
function boardFor(p) {
  return E.boardUnitsOf(p.units).map((u) => ({ uid: u.uid, heroId: u.heroId, star: u.star, pos: u.pos.slice(), bookIds: E.unitBookIds(u) }))
    .sort((a, b) => (a.pos[0] - b.pos[0]) || (a.pos[1] - b.pos[1]));
}
function privatePlayer(p) {
  return {
    slot: p.slot, name: p.name, hp: p.hp, gold: p.gold, level: p.level, xp: p.xp,
    xpNeeded: E.xpNeeded(p.level), streak: p.streak, ready: !!p.ready,
    connected: !!p.connected, bot: !!p.bot,
    units: E.cloneUnits(p.units), shop: p.shop.slice(), lastIncome: p.lastIncome || null,
    freeRefresh: p.freeRefresh || 0, shopLocked: !!p.shopLocked, books: (p.books || []).slice(),
    booksMax: E.MAX_BOOKS, booksPerUnit: E.MAX_BOOKS_PER_UNIT, lastBattle: p.lastBattle || null,
    banPicks: (p.banPicks || []).slice(), banned: (p.banned || []).slice(),
    equipSelect: p.equipSelect ? {
      round: p.equipSelect.round, offers: p.equipSelect.offers.slice(),
      freeRefreshUsed: !!p.equipSelect.freeRefreshUsed, picked: !!p.equipSelect.picked
    } : null
  };
}
function makeState(room, p) {
  const opp = room.players[1 - p.slot] || null;
  return {
    type: 'state',
    phase: room.phase,
    roomCode: room.code,
    practice: room.practice,
    mode: room.mode,
    modeName: E.getMode(room.mode).name,
    needCopies: E.getMode(room.mode).copiesToUpgrade,
    round: room.round,
    youSlot: p.slot,
    deadline: room.deadline || 0,
    prepMs: room.prepMs || 0,
    bp: room.bp ? {
      step: room.bp.step,
      order: room.bp.order.slice(),
      activeSlot: room.bp.activeSlot,
      yourTurn: room.bp.activeSlot === p.slot,
      youPicked: (p.banPicks || []).length >= 1,
      opponentPicked: opp ? (opp.banPicks || []).length >= 1 : true,
      picks: room.bp.picks.slice(),
      candidates: banCandidates(room)
    } : null,
    speed: SPEED,
    serverNow: Date.now(),
    you: privatePlayer(p),
    opponent: opp ? { slot: opp.slot, name: opp.name, hp: opp.hp, level: opp.level, streak: opp.streak, connected: !!opp.connected, bot: !!opp.bot, board: boardFor(opp) } : null,
    players: room.players.filter(Boolean).map(publicPlayer)
  };
}
function sendStateTo(room, p) {
  if (!p || !p.peer) return;
  send(p.peer, makeState(room, p));
}
function broadcastState(room) {
  for (const p of room.players) if (p && p.peer) sendStateTo(room, p);
}
function sendLobby(room) {
  const players = room.players.filter(Boolean).map((p) => ({ slot: p.slot, name: p.name, connected: !!p.connected, bot: !!p.bot }));
  for (const p of room.players) {
    if (!p || !p.peer) continue;
    send(p.peer, {
      type: 'lobby', roomCode: room.code, youSlot: p.slot, practice: room.practice,
      mode: room.mode, modeName: E.getMode(room.mode).name,
      players, canStart: !room.practice && players.length === 2 && players.every((x) => x.connected)
    });
  }
}
function sendGameOver(room) {
  const players = room.players.filter(Boolean).map((p) => Object.assign(publicPlayer(p), { rematch: !!p.rematch }));
  const alive = room.players.filter((p) => p && p.hp > 0);
  let winner = null;
  if (alive.length === 1) winner = alive[0].slot;
  for (const p of room.players) {
    if (!p || !p.peer) continue;
    send(p.peer, {
      type: 'gameover', roomCode: room.code, youSlot: p.slot, winner,
      draw: winner === null, round: room.round, mode: room.mode, modeName: E.getMode(room.mode).name,
      reason: winner === null ? 'draw' : 'eliminated',
      players
    });
  }
}

function sendBattleMessage(room, p, elapsedMs) {
  if (!p || !p.peer || !room.battle) return;
  send(p.peer, {
    type: 'battle', round: room.round, youSlot: p.slot,
    playback: room.battle.data,
    speed: SPEED,
    elapsedMs: elapsedMs || 0,
    endsAt: room.battle.endsAt,
    result: room.battle.result[p.slot],
    opponentResult: room.battle.result[1 - p.slot],
    players: room.players.filter(Boolean).map(publicPlayer)
  });
}

// ---------------- 游戏流程 ----------------
function applyXp(p, amount) {
  const res = E.gainXp(p.level, p.xp, amount);
  p.level = res.level; p.xp = res.xp;
  return res;
}

function resetForNewGame(room) {
  room.round = 1;
  room.battle = null;
  room.bp = null;
  room.rematchVotes.clear();
  for (const p of room.players) {
    if (!p) continue;
    p.hp = E.START_HP; p.gold = E.START_GOLD; p.level = E.START_LEVEL; p.xp = 0;
    p.streak = 0; p.units = []; p.shop = E.rollShop(E.START_LEVEL, Math.random, room.round); p.ready = false;
    p.rematch = false; p.lastIncome = null; p.freeRefresh = 0; p.lastBattle = null;
    p.shopLocked = false; p.books = []; p.equipSelect = null;
    p.banPicks = []; p.banned = [];
  }
}

function startGame(room) {
  if (room.phase !== 'lobby' && room.phase !== 'gameover') return;
  resetForNewGame(room);
  beginPrep(room, FIRST_PREP_MS);
}

// ---------------- 第 5 回合前 BP：血量多者先禁 1 人，血量少者再禁 1 人 ----------------
function banBoardHeroIds(room) {
  const set = new Set();
  for (const p of room.players.filter(Boolean)) {
    for (const u of E.boardUnitsOf(p.units || [])) set.add(u.heroId);
  }
  return set;
}
function banCandidates(room) {
  const onBoard = banBoardHeroIds(room);
  const picked = room.bp && room.bp.picks ? room.bp.picks : [];
  return E.HERO_ORDER.filter((id) => E.HEROES[id] && !onBoard.has(id) && picked.indexOf(id) < 0);
}
function randomBanPick(room) {
  const pool = banCandidates(room);
  return pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
}
function scheduleBanTimer(room) {
  clearRoomTimer(room);
  if (!room.bp || room.phase !== 'ban') return;
  const wait = Math.max(100, room.bp.deadline - Date.now());
  room.timer = setTimeout(() => { room.timer = null; banTimeout(room); }, wait);
}
function startBan(room) {
  clearRoomTimer(room);
  room.phase = 'ban';
  room.battle = null;
  room.prepMs = BAN_STEP_MS;
  // 血量高者先禁；血量相同时 1 号位先禁
  const ordered = room.players.filter(Boolean).slice()
    .sort((a, b) => (b.hp - a.hp) || (a.slot - b.slot));
  room.bp = {
    step: 1,
    order: ordered.map((p) => p.slot),
    activeSlot: ordered[0] ? ordered[0].slot : 0,
    picks: [],
    deadline: Date.now() + Math.max(100, Math.round(BAN_STEP_MS / SPEED))
  };
  room.deadline = room.bp.deadline;
  for (const p of room.players) {
    if (!p) continue;
    p.banPicks = [];
    p.banned = [];
    p.ready = false;
  }
  touch(room);
  broadcastState(room);
  scheduleBanTimer(room);
  autoBotBanIfNeeded(room);
}
function commitBan(room, player, heroId) {
  if (!room.bp || room.phase !== 'ban') return false;
  if (player.slot !== room.bp.activeSlot) return false;
  if ((player.banPicks || []).length >= 1) return false;
  if (banCandidates(room).indexOf(heroId) < 0) return false;
  player.banPicks = [heroId];
  room.bp.picks.push(heroId);
  advanceBan(room);
  return true;
}
function autoBotBanIfNeeded(room) {
  if (!room.bp || room.phase !== 'ban') return;
  const p = room.players[room.bp.activeSlot];
  if (!p || !p.bot || (p.banPicks || []).length >= 1) return;
  const id = randomBanPick(room);
  if (id) commitBan(room, p, id);
  else advanceBan(room);
}
function banTimeout(room) {
  if (room.phase !== 'ban' || !room.bp) return;
  const p = room.players[room.bp.activeSlot];
  if (!p) return;
  if ((p.banPicks || []).length >= 1) { advanceBan(room); return; }
  const id = randomBanPick(room);
  if (id) commitBan(room, p, id);
  else advanceBan(room);
}
function advanceBan(room) {
  if (room.phase !== 'ban' || !room.bp) return;
  const players = room.players.filter(Boolean);
  if (players.length < 2) return;
  const allDone = room.bp.order.every((slot) => {
    const p = room.players[slot];
    return p && (p.banPicks || []).length >= 1;
  });
  if (allDone) { finishBan(room); return; }
  if (room.bp.step < 2) {
    room.bp.step = 2;
    room.bp.activeSlot = room.bp.order[1];
    room.bp.deadline = Date.now() + Math.max(100, Math.round(BAN_STEP_MS / SPEED));
    room.deadline = room.bp.deadline;
    touch(room);
    broadcastState(room);
    scheduleBanTimer(room);
    autoBotBanIfNeeded(room);
  }
}
function finishBan(room) {
  clearRoomTimer(room);
  const players = room.players.filter(Boolean);
  if (players.length < 2 || !room.bp) return;
  const banned = [];
  for (const slot of room.bp.order) {
    const p = room.players[slot];
    if (p && p.banPicks && p.banPicks[0]) banned.push(p.banPicks[0]);
  }
  for (const p of players) {
    p.banned = banned.slice();
    p.ready = false;
  }
  room.bp = null;
  room.deadline = 0;
  touch(room);
  const names = banned.map((id) => { const h = E.HEROES[id]; return h ? h.name : id; });
  notifyRoom(room, '禁用阶段结束：' + names.join('、') + ' 本局双方不可购买');
  beginPrep(room, PREP_MS);
}

function onBanTeacher(room, player, peer, msg) {
  if (room.phase !== 'ban' || !room.bp) return;
  if (player.slot !== room.bp.activeSlot) {
    return reject(peer, '还没轮到你禁用，请等对手先选');
  }
  if ((player.banPicks || []).length >= 1) return reject(peer, '你本轮已经禁用过一位老师了');
  const heroId = String(msg.heroId || '');
  if (!E.HEROES[heroId]) return reject(peer, '未知老师');
  if (banBoardHeroIds(room).has(heroId)) return reject(peer, '不能禁用双方已经上场的老师');
  if (room.bp.picks.indexOf(heroId) >= 0) return reject(peer, '这位老师已经被禁用');
  if (!commitBan(room, player, heroId)) return reject(peer, '该老师当前无法禁用');
}

function beginPrep(room, prepMsRaw) {
  clearRoomTimer(room);
  room.phase = 'prep';
  room.battle = null;
  room.prepMs = prepMsRaw;
  const realMs = Math.max(200, prepMsRaw / SPEED);
  room.deadline = Date.now() + realMs;
  for (const p of room.players) {
    if (!p) continue;
    if (p.bot) {
      p.equipSelect = null;
      botPrep(room, p);
      p.ready = true;
    } else {
      p.ready = false;
      // 每 3 轮出现一次免费装备选择；未选择的窗口会一直保留到被下一次窗口替换
      if (room.round % 3 === 0) {
        p.equipSelect = { round: room.round, offers: E.rollEquipmentOffers(Math.random), freeRefreshUsed: false, picked: false };
      }
    }
  }
  touch(room);
  broadcastState(room);
  room.timer = setTimeout(() => { room.timer = null; beginBattle(room); }, realMs);
}

function beginBattle(room) {
  if (room.phase !== 'prep' || !rooms.has(room.code)) return;
  clearRoomTimer(room);
  const players = room.players.filter(Boolean);
  if (players.length < 2) return;
  room.phase = 'battle';
  touch(room);
  for (const p of players) { p.units = E.fillBoard(p.units, p.level); p.lastBattle = null; }

  const teams = [
    E.buildTeamForBattle(E.boardUnitsOf(room.players[0].units), 0),
    E.buildTeamForBattle(E.boardUnitsOf(room.players[1].units), 1)
  ];
  const data = E.simulateBattle({ teams, seed: Math.floor(Math.random() * 0x7fffffff), round: room.round });
  const winner = data.winner;
  const base = 2 + Math.floor(room.round / 3);
  const starDmg = [0, 2, 3, 5];
  const surv = [0, 1].map((side) => data.survivors.filter((s) => s.side === side));
  const sumSurv = (arr) => arr.reduce((n, s) => n + (s.clone ? 0 : starDmg[s.star || 1]), 0);
  const result = {};
  for (const p of players) {
    const slot = p.slot;
    let dmg = 0;
    if (winner === null) dmg = base + Math.floor(surv[slot].length / 2);
    else if (winner !== slot) dmg = base + sumSurv(surv[winner]);
    dmg = Math.min(10, dmg); // 每回合玩家最多损失 10 点生命
    const hpBefore = p.hp;
    p.hp = Math.max(0, p.hp - dmg);
    // 连胜/连败
    if (winner === null) p.streak = 0;
    else if (winner === slot) p.streak = p.streak > 0 ? p.streak + 1 : 1;
    else p.streak = p.streak < 0 ? p.streak - 1 : -1;
    result[slot] = {
      slot, dmg, hpBefore, hpAfter: p.hp, streak: p.streak, won: winner === slot,
      winBonus: 0
    };
  }
  const playbackMs = Math.max(800, data.durationMs + 2800) / SPEED;
  const now = Date.now();
  room.battle = { data, result, startedAt: now, endsAt: now + playbackMs, playbackMs, winner, timedOut: !!data.timedOut };
  room.deadline = now + playbackMs;
  for (const p of players) if (p.peer) sendBattleMessage(room, p, 0);
  room.timer = setTimeout(() => { room.timer = null; finishBattlePlayback(room); }, playbackMs);
}

// 战斗动画播放完毕：先播报胜负并停留几秒，再进入下一回合准备阶段
function sendBattleEnd(room, p, holdMs) {
  if (!p || !p.peer || !room.battle) return;
  const res = room.battle.result[p.slot];
  const ownStats = (room.battle.data.stats || []).filter((s) => s.side === p.slot);
  const now = Date.now();
  p.lastBattle = {
    round: room.round, won: !!res.won, winner: room.battle.winner, dmg: res.dmg,
    streak: res.streak, stats: ownStats, endedAt: now
  };
  send(p.peer, {
    type: 'battleEnd', round: room.round, youSlot: p.slot,
    winner: room.battle.winner, result: res, opponentResult: room.battle.result[1 - p.slot],
    stats: ownStats, holdMs: holdMs, endsAt: now + holdMs,
    players: room.players.filter(Boolean).map(publicPlayer)
  });
}
function broadcastBattleEnd(room) {
  const holdMs = room.battle && room.battle.holdMs ? room.battle.holdMs : BATTLE_RESULT_HOLD_MS;
  for (const p of room.players) sendBattleEnd(room, p, holdMs);
}
function finishBattlePlayback(room) {
  if (room.phase !== 'battle' || !room.battle || room.battle.ended) return;
  clearRoomTimer(room);
  const now = Date.now();
  room.battle.ended = true;
  room.battle.holdMs = BATTLE_RESULT_HOLD_MS;
  room.battle.endsAt = now + BATTLE_RESULT_HOLD_MS;
  room.battle.finishAt = room.battle.endsAt;
  room.deadline = room.battle.finishAt;
  broadcastBattleEnd(room);
  room.timer = setTimeout(() => { room.timer = null; finalizeBattle(room); }, BATTLE_RESULT_HOLD_MS);
}

function finalizeBattle(room) {
  if (room.phase !== 'battle' || !rooms.has(room.code)) return;
  clearRoomTimer(room);
  const players = room.players.filter(Boolean);
  const alive = players.filter((p) => p.hp > 0);
  let gameOver = false;
  if (alive.length <= 1) gameOver = true;
  if (gameOver) {
    room.phase = 'gameover';
    room.deadline = 0;
    room.battle = null;
    for (const p of players) {
      p.ready = false;
      p.rematch = !!p.bot;
    }
    touch(room);
    sendGameOver(room);
    return;
  }
  const battleWinner = room.battle ? room.battle.winner : null;
  room.round += 1;
  const synergyBySlot = {};
  for (const p of players) {
    // 上一回合的败方获得本回合一次免费刷新；不跨回合累计
    p.freeRefresh = (battleWinner !== null && p.slot !== battleWinner) ? 1 : 0;
    const syn = E.computeSynergy(E.boardUnitsOf(p.units));
    synergyBySlot[p.slot] = syn;
    const income = E.calcIncome(p.gold, p.streak, 0, syn.goldPerRound || 0);
    p.gold += income.total;
    const up = applyXp(p, 2);
    p.lastIncome = {
      base: income.base, interest: income.interest, win: income.win, streak: income.streak,
      extra: income.extra, steal: 0, total: income.total, xpGain: 2, leveledUp: up.gained > 0,
      headteacherActive: syn.traits.some((t) => t.id === 'class_headteacher' && t.active),
      shopCarried: !!p.shopLocked
    };
  }
  // 「偷钱」羁绊：每回合结算时从对手处偷取金币
  for (const p of players) {
    const syn = synergyBySlot[p.slot];
    const want = syn ? (syn.stealGold || 0) : 0;
    if (want <= 0) continue;
    const opp = room.players[1 - p.slot];
    if (!opp) continue;
    const take = Math.min(want, Math.max(0, opp.gold));
    p.gold += take;
    opp.gold -= take;
    if (p.lastIncome) { p.lastIncome.steal = take; p.lastIncome.total += take; }
  }
  for (const p of players) {
    // 锁定商店：本轮卡池保留到下一回合；解锁后才会正常刷新
    if (!p.shopLocked) p.shop = E.rollShop(p.level, Math.random, room.round);
  }
  // 第 5 回合开始前先进行 BP：血量多者先禁 1 人，血量少者再禁 1 人，结束后进入准备阶段
  if (room.round === 5) { startBan(room); return; }
  beginPrep(room, PREP_MS);
}

function checkReady(room) {
  if (room.phase !== 'prep') return;
  const players = room.players.filter(Boolean);
  if (players.length < 2) return;
  if (players.every((p) => p.ready)) {
    clearRoomTimer(room);
    beginBattle(room);
  }
}

function checkRematch(room) {
  if (room.phase !== 'gameover') return;
  const players = room.players.filter(Boolean);
  if (players.length < 2) return;
  if (players.every((p) => p.rematch)) {
    // 至少需要一位真人玩家在场，避免纯 AI 无限重开
    if (!players.some((p) => p.peer)) return;
    startGame(room);
  }
}

function checkGameOverRematch(room) {
  const players = room.players.filter(Boolean);
  if (players.length < 2) return false;
  if (players.every((p) => p.rematch)) {
    if (!players.some((p) => p.peer)) return false;
    startGame(room); return true;
  }
  return false;
}

// ---------------- AI ----------------
function bestShopPick(room, p) {
  const boardCount = E.boardUnitsOf(p.units).length;
  for (let i = 0; i < p.shop.length; i++) {
    const heroId = p.shop[i];
    if (!heroId) continue;
    if (E.purchaseBlockReason(p.units, heroId, p.banned)) continue;
    const cost = E.HEROES[heroId].cost;
    if (cost > p.gold) continue;
    if (E.wouldUpgrade(p.units, heroId, p.level, E.needCopies(room.mode))) return i;
    const owned = p.units.some((u) => u.heroId === heroId);
    if (owned || p.units.length < p.level + 3) return i;
  }
  for (let i = 0; i < p.shop.length; i++) {
    const heroId = p.shop[i];
    if (!heroId) continue;
    if (E.purchaseBlockReason(p.units, heroId, p.banned)) continue;
    if (E.HEROES[heroId].cost <= p.gold) return i;
  }
  return -1;
}

function botPrep(room, p) {
  p.ready = false;
  // 上一回合输了的 AI 先用掉本回合免费刷新
  if (p.freeRefresh > 0) {
    p.freeRefresh = 0;
    p.shop = E.rollShop(p.level, Math.random, room.round);
  }
  // 等级落后时买一次经验
  if (p.level < E.MAX_LEVEL && p.gold >= 8 && room.round >= 2) {
    p.gold -= 4; applyXp(p, 4);
  }
  let guard = 0;
  while (guard++ < 12) {
    const idx = bestShopPick(room, p);
    if (idx < 0) break;
    const heroId = p.shop[idx];
    const cost = E.HEROES[heroId].cost;
    if (cost > p.gold) break;
    const res = E.acquireUnit(p.units, heroId, p.level, newUid(), E.needCopies(room.mode));
    if (!res.ok) break;
    p.gold -= cost; p.units = res.units; p.shop[idx] = null;
  }
  // 偶尔刷新找升星
  if (p.gold >= 6 && room.round >= 3) {
    p.gold -= 2;
    p.shop = E.rollShop(p.level, Math.random, room.round);
    let g2 = 0;
    while (g2++ < 4) {
      const idx = bestShopPick(room, p);
      if (idx < 0) break;
      const heroId = p.shop[idx], cost = E.HEROES[heroId].cost;
      if (cost > p.gold) break;
      const res = E.acquireUnit(p.units, heroId, p.level, newUid(), E.needCopies(room.mode));
      if (!res.ok) break;
      p.gold -= cost; p.units = res.units; p.shop[idx] = null;
    }
  }
  // 多余金币升等级
  while (p.level < E.MAX_LEVEL && p.gold >= 4 && p.level < Math.min(7, room.round + 2)) {
    p.gold -= 4; applyXp(p, 4);
  }
  p.units = E.autoArrange(p.units, p.level);
  p.ready = true;
}

// ---------------- 消息处理 ----------------
function handleMessage(peer, msg) {
  const t = msg.type;
  if (t === 'ping') { peer.send({ type: 'pong', t: Date.now() }); return; }

  // 本机浏览器已经通过中继加入别人的房间：除换房/离开外，所有操作转发给房主端
  if (peer.remote) {
    if (t === 'leave') { remoteGuestLeave(peer, true); return; }
    if (t === 'join') { remoteGuestLeave(peer, true); return onJoin(peer, msg); }
    if (t === 'resume') { remoteGuestLeave(peer, true); return onResume(peer, msg); }
    if (t === 'create') { remoteGuestLeave(peer, true); return onCreate(peer, msg); }
    if (t === 'practice') { remoteGuestLeave(peer, true); return onPractice(peer, msg); }
    if (RELAY && relay) relay.sendUp(peer.remote.clientId, msg);
    return;
  }

  if (t === 'create') return onCreate(peer, msg);
  if (t === 'join') return onJoin(peer, msg);
  if (t === 'practice') return onPractice(peer, msg);
  if (t === 'resume') return onResume(peer, msg);
  if (t === 'leave') {
    // 明确退房：大厅中离开会删除/腾出座位；对局中离开会由 AI 接管，对手不会被卡住
    detachPeer(peer);
    try { peer.close(); } catch (e) { /* ignore */ }
    return;
  }

  const room = peer.room, player = peer.player;
  if (!room || !player) return;
  touch(room);

  // 跳过动画：第一次跳过先到战斗播报画面，播报停留结束后再进入下一回合。
  if (t === 'skip') {
    if (room.phase === 'battle') {
      if (room.battle && !room.battle.ended) finishBattlePlayback(room);
      else finalizeBattle(room);
    }
    return;
  }

  if (t === 'start') {
    if (room.phase !== 'lobby') return;
    if (player.slot !== room.hostSlot) return send(peer, { type: 'toast', text: '只有房主可以开始游戏' });
    const ps = room.players.filter(Boolean);
    if (ps.length < 2 || !ps.every((p) => p.connected)) return send(peer, { type: 'toast', text: '等待对手加入房间' });
    return startGame(room);
  }
  if (t === 'rename') {
    player.name = cleanName(msg.name);
    if (room.phase === 'lobby') sendLobby(room); else broadcastState(room);
    return;
  }
  if (t === 'rematch') {
    if (room.phase !== 'gameover') return;
    player.rematch = true;
    checkRematch(room);
    if (room.phase === 'gameover') sendGameOver(room);
    return;
  }
  if (t === 'ping') return;

  // 第 5 回合前的禁用阶段：血量多者先禁 1 人，血量少者再禁 1 人
  if (t === 'banTeacher') {
    if (room.phase !== 'ban') return;
    if (player.bot) return;
    return onBanTeacher(room, player, peer, msg);
  }

  if (room.phase !== 'prep' && room.phase !== 'battle') return;
  if (player.bot) return;

  // 战斗过程中也可以买卡、卖卡、调整装备（已开始的这一场战斗使用开战时的阵容快照）
  if (room.phase === 'battle') {
    if (t === 'buy') return onBuy(room, player, peer, msg);
    if (t === 'sell') return onSell(room, player, peer, msg);
    if (t === 'lockShop') return onLock(room, player, peer, msg);
    if (t === 'pickEquipment') return onPickEquipment(room, player, peer, msg);
    if (t === 'refreshEquipment') return onRefreshEquipment(room, player, peer);
    if (t === 'buyBook') return reject(peer, '购买装备功能已取消：每 3 轮会自动出现免费装备选择');
    if (t === 'equipBook') return onEquipBook(room, player, peer, msg);
    if (t === 'unequipBook') return onUnequipBook(room, player, peer, msg);
    return;
  }

  if (t === 'buy') return onBuy(room, player, peer, msg);
  if (t === 'refresh') return onRefresh(room, player, peer);
  if (t === 'lockShop') return onLock(room, player, peer, msg);
  if (t === 'pickEquipment') return onPickEquipment(room, player, peer, msg);
  if (t === 'refreshEquipment') return onRefreshEquipment(room, player, peer);
  if (t === 'buyBook') return reject(peer, '购买装备功能已取消：每 3 轮会自动出现免费装备选择');
  if (t === 'equipBook') return onEquipBook(room, player, peer, msg);
  if (t === 'unequipBook') return onUnequipBook(room, player, peer, msg);
  if (t === 'buyXp') return onBuyXp(room, player, peer);
  if (t === 'sell') return onSell(room, player, peer, msg);
  if (t === 'move') return onMove(room, player, peer, msg);
  if (t === 'autoArrange') {
    player.units = E.autoArrange(player.units, player.level);
    return broadcastState(room);
  }
  if (t === 'ready') {
    player.ready = true;
    broadcastState(room);
    checkReady(room);
    return;
  }
}

function onCreate(peer, msg) {
  if (peer.room) detachPeer(peer);
  const code = newRoomCode();
  const room = makeRoom(code, false, msg.mode);
  const p = makePlayer(0, cleanName(msg.name), newToken());
  room.players[0] = p;
  rooms.set(code, room);
  attachPeer(peer, room, p);
  log('房间 ' + code + ' 创建，房主 ' + p.name);
  send(peer, { type: 'welcome', roomCode: code, token: p.token, youSlot: 0, practice: false, mode: room.mode });
  sendLobby(room);
}

function onJoin(peer, msg) {
  if (peer.room) detachPeer(peer);
  const code = String(msg.roomCode || msg.room || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    if (RELAY && !(peer instanceof RelayPeer)) {
      if (!/^[A-Z0-9]{4}$/.test(code)) return send(peer, { type: 'error', text: '房间号格式不正确' });
      return remoteGuestJoin(peer, code, cleanName(msg.name));
    }
    return send(peer, { type: 'error', text: '房间不存在或已关闭' });
  }
  if (room.phase !== 'lobby') return send(peer, { type: 'error', text: '游戏已经开始了，无法中途加入' });
  if (room.players[1]) return send(peer, { type: 'error', text: '房间已满' });
  const p = makePlayer(1, cleanName(msg.name), newToken());
  room.players[1] = p;
  attachPeer(peer, room, p);
  log('房间 ' + code + ' 加入 ' + p.name);
  send(peer, { type: 'welcome', roomCode: code, token: p.token, youSlot: 1, practice: false, mode: room.mode });
  notifyRoom(room, p.name + ' 加入了房间', 1);
  sendLobby(room);
}

function onPractice(peer, msg) {
  if (peer.room) detachPeer(peer);
  const code = newRoomCode();
  const room = makeRoom(code, true, msg.mode);
  const p0 = makePlayer(0, cleanName(msg.name), newToken());
  const bot = makePlayer(1, 'AI 老师', null, { bot: true, connected: false });
  room.players[0] = p0; room.players[1] = bot;
  rooms.set(code, room);
  attachPeer(peer, room, p0);
  log('练习模式 ' + code + ' 玩家 ' + p0.name);
  send(peer, { type: 'welcome', roomCode: code, token: p0.token, youSlot: 0, practice: true, mode: room.mode });
  startGame(room);
}

function onResume(peer, msg) {
  const code = String(msg.roomCode || msg.room || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) {
    if (RELAY && !(peer instanceof RelayPeer)) return remoteGuestResume(peer, code, String(msg.token || ''));
    return send(peer, { type: 'error', text: '房间已关闭，无法恢复' });
  }
  const p = findPlayerByToken(room, String(msg.token || ''));
  if (!p) return send(peer, { type: 'error', text: '身份校验失败' });
  if (peer.player && peer.player !== p && peer.room) detachPeer(peer);
  if (p.peer && p.peer !== peer) {
    const old = p.peer;
    p.peer = null;
    try { old.room = null; old.player = null; old.close(); } catch (e) { /* ignore */ }
  }
  attachPeer(peer, room, p);
  touch(room);
  send(peer, { type: 'welcome', roomCode: code, token: p.token, youSlot: p.slot, practice: room.practice, resumed: true, mode: room.mode });
  if (room.phase === 'lobby') { sendLobby(room); return; }
  sendStateTo(room, p);
  if (room.phase === 'battle' && room.battle) {
    sendBattleMessage(room, p, Math.max(0, Date.now() - room.battle.startedAt));
    if (room.battle.ended) sendBattleEnd(room, p, Math.max(0, room.battle.endsAt - Date.now()));
  } else if (room.phase === 'gameover') {
    sendGameOver(room);
  }
  // 通知对手状态已恢复
  broadcastState(room);
  if (room.phase === 'prep') checkReady(room);
}

function reject(peer, text) { if (peer) peer.send({ type: 'toast', text }); }

function onBuy(room, player, peer, msg) {
  const idx = Number(msg.slotIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx >= player.shop.length) return reject(peer, '无效的商品位置');
  const heroId = player.shop[idx];
  if (!heroId) return reject(peer, '这个位置已经买过了');
  const hero = E.HEROES[heroId];
  if (!hero) return reject(peer, '未知老师');
  const block = E.purchaseBlockReason(player.units, heroId, player.banned);
  if (block === 'banned') return reject(peer, '这位老师已被对手禁用，无法购买');
  if (block === 'exclusive') return reject(peer, '王俊成和丁峰同时只能拥有一个');
  if (player.gold < hero.cost) return reject(peer, '金币不足');
  const res = E.acquireUnit(player.units, heroId, player.level, newUid(), E.needCopies(room.mode));
  if (!res.ok) return reject(peer, res.reason || '无法购买');
  player.gold -= hero.cost;
  player.units = res.units;
  if (res.removedBooks && res.removedBooks.length) {
    player.books = (player.books || []).concat(res.removedBooks);
  }
  player.shop[idx] = null;
  broadcastState(room);
  if (res.upgraded) notifyRoom(room, player.name + ' 合成了更高星的老师！');
}

function onLock(room, player, peer, msg) {
  player.shopLocked = msg.locked === undefined || msg.locked === null ? !player.shopLocked : !!msg.locked;
  broadcastState(room);
  reject(peer, player.shopLocked ? '商店已锁定：本轮卡牌会保留到下一回合' : '商店已解锁，下回合正常刷新');
}

function ensureUnitBooks(unit) {
  if (!Array.isArray(unit.bookIds)) unit.bookIds = E.unitBookIds(unit);
  delete unit.bookId;
  return unit.bookIds;
}

function onPickEquipment(room, player, peer, msg) {
  const sel = player.equipSelect;
  if (!sel || sel.picked) return reject(peer, '当前没有可选择的装备');
  const id = String(msg.bookId || '');
  const book = E.getBook(id);
  if (!book) return reject(peer, '未知的装备');
  if (!sel.offers.includes(id)) return reject(peer, '这件装备不在本轮选择中');
  const books = player.books || (player.books = []);
  const owned = books.length + player.units.reduce((n, u) => n + E.unitBookIds(u).length, 0);
  if (owned >= E.MAX_BOOKS) return reject(peer, '装备已满（最多 ' + E.MAX_BOOKS + ' 件）');
  books.push(id);
  sel.picked = true;
  broadcastState(room);
  reject(peer, '已获得《' + book.name + '》：在装备栏点击老师即可穿戴（每位老师最多 ' + E.MAX_BOOKS_PER_UNIT + ' 件）');
}

function onRefreshEquipment(room, player, peer) {
  const sel = player.equipSelect;
  if (!sel || sel.picked) return reject(peer, '当前没有可刷新的装备选择');
  if (sel.freeRefreshUsed) {
    if (player.gold < 2) return reject(peer, '金币不足（刷新装备选择需要 2 金币）');
    player.gold -= 2;
  } else {
    sel.freeRefreshUsed = true;
  }
  sel.offers = E.rollEquipmentOffers(Math.random);
  broadcastState(room);
}

function onEquipBook(room, player, peer, msg) {
  const uid = String(msg.uid || '');
  const bookId = String(msg.bookId || '');
  const unit = player.units.find((u) => u.uid === uid);
  if (!unit) return reject(peer, '找不到该老师');
  const book = E.getBook(bookId);
  if (!book) return reject(peer, '未知的装备');
  const bookIds = ensureUnitBooks(unit);
  if (bookIds.length >= E.MAX_BOOKS_PER_UNIT) return reject(peer, '每位老师最多穿戴 ' + E.MAX_BOOKS_PER_UNIT + ' 件装备，请先卸下一件');
  const books = player.books || (player.books = []);
  const bi = books.indexOf(bookId);
  if (bi < 0) return reject(peer, '装备栏里没有这件未穿戴的装备');
  books.splice(bi, 1);
  bookIds.push(bookId);
  broadcastState(room);
  reject(peer, '已为 ' + E.HEROES[unit.heroId].name + ' 穿戴《' + book.name + '》（' + bookIds.length + '/' + E.MAX_BOOKS_PER_UNIT + '）');
}

function onUnequipBook(room, player, peer, msg) {
  const uid = String(msg.uid || '');
  const unit = player.units.find((u) => u.uid === uid);
  if (!unit) return reject(peer, '找不到该老师');
  const bookIds = ensureUnitBooks(unit);
  if (!bookIds.length) return reject(peer, '这位老师没有穿戴装备');
  const wantId = msg.bookId ? String(msg.bookId) : '';
  const bi = wantId ? bookIds.indexOf(wantId) : bookIds.length - 1;
  if (bi < 0) return reject(peer, '这位老师没有穿戴这件装备');
  const oldId = bookIds.splice(bi, 1)[0];
  const books = player.books || (player.books = []);
  books.push(oldId);
  const old = E.getBook(oldId);
  broadcastState(room);
  reject(peer, '已卸下《' + (old ? old.name : '装备') + '》，装备已放回装备栏');
}

function onRefresh(room, player, peer) {
  if (player.shopLocked) return reject(peer, '商店已锁定，请先解锁再刷新');
  if (player.freeRefresh > 0) {
    player.freeRefresh -= 1;
    player.shop = E.rollShop(player.level, Math.random, room.round);
    broadcastState(room);
    return;
  }
  if (player.gold < 2) return reject(peer, '金币不足（刷新需要 2 金币）');
  player.gold -= 2;
  player.shop = E.rollShop(player.level, Math.random, room.round);
  broadcastState(room);
}

function onBuyXp(room, player, peer) {
  if (player.level >= E.MAX_LEVEL) return reject(peer, '已经达到最高等级');
  if (player.gold < 4) return reject(peer, '金币不足（购买经验需要 4 金币）');
  player.gold -= 4;
  const up = applyXp(player, 4);
  broadcastState(room);
  if (up.gained > 0) notifyRoom(room, player.name + ' 升到了 ' + player.level + ' 级！');
}

function onSell(room, player, peer, msg) {
  const uid = String(msg.uid || '');
  const idx = player.units.findIndex((u) => u.uid === uid);
  if (idx < 0) return reject(peer, '找不到该老师');
  const u = player.units[idx];
  const value = E.sellValue(u.heroId, u.star, E.needCopies(room.mode));
  player.gold += value;
  const heldBooks = E.unitBookIds(u);
  if (heldBooks.length) {
    player.books = (player.books || []).concat(heldBooks);
  }
  player.units.splice(idx, 1);
  // 重整备战席索引
  let bi = 0;
  for (const x of player.units) if (x.zone === 'bench') { x.pos = [bi]; bi++; }
  broadcastState(room);
  reject(peer, '已出售 ' + E.HEROES[u.heroId].name + '，获得 ' + value + ' 金币');
}

function onMove(room, player, peer, msg) {
  const uid = String(msg.uid || '');
  const dst = msg.to;
  if (!dst || typeof dst !== 'object') return;
  const mover = player.units.find((u) => u.uid === uid);
  if (!mover) return reject(peer, '找不到该老师');
  const isBoard = dst.zone === 'board';
  if (!isBoard && dst.zone !== 'bench') return;
  const pos = Array.isArray(dst.pos) ? dst.pos.map(Number) : null;
  if (!pos) return;
  if (isBoard) {
    const r = pos[0], c = pos[1];
    if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || r >= E.BOARD_ROWS || c < 0 || c >= E.BOARD_COLS) return reject(peer, '无效位置');
    const occ = player.units.find((u) => u.zone === 'board' && u.pos[0] === r && u.pos[1] === c);
    if (mover.zone === 'board') {
      if (occ && occ !== mover) {
        const old = mover.pos.slice();
        occ.pos = old; mover.pos = [r, c];
      } else {
        mover.pos = [r, c];
      }
    } else {
      if (occ) {
        // 与棋盘上的老师交换位置
        const oldBenchPos = mover.pos.slice();
        mover.zone = 'board'; mover.pos = [r, c];
        occ.zone = 'bench'; occ.pos = oldBenchPos;
        reindexBench(player.units);
      } else {
        const boardCount = player.units.filter((u) => u.zone === 'board').length;
        if (boardCount >= player.level) return reject(peer, '上阵名额已满（' + player.level + ' 级可上阵 ' + player.level + ' 名）');
        mover.zone = 'board'; mover.pos = [r, c];
      }
    }
  } else {
    const i = pos[0];
    if (!Number.isInteger(i) || i < 0 || i >= E.BENCH_SIZE) return reject(peer, '无效的备战席位置');
    const occ = player.units.find((u) => u.zone === 'bench' && u.pos[0] === i);
    if (mover.zone === 'bench') {
      if (occ && occ !== mover) {
        const old = mover.pos[0]; occ.pos = [old]; mover.pos = [i];
      } else {
        mover.pos = [i];
      }
    } else {
      if (occ) {
        // 与备战席老师交换
        const oldPos = mover.pos.slice();
        mover.zone = 'bench'; mover.pos = [i];
        occ.zone = 'board'; occ.pos = oldPos;
      } else {
        mover.zone = 'bench'; mover.pos = [i];
      }
    }
  }
  broadcastState(room);
}

function reindexBench(units) {
  const bench = units.filter((u) => u.zone === 'bench').sort((a, b) => a.pos[0] - b.pos[0]);
  bench.forEach((u, i) => { u.pos = [i]; });
}

// ---------------- 会话清理 / 静态服务 ----------------
function cleanupRooms() {
  const now = Date.now();
  for (const room of Array.from(rooms.values())) {
    const hasHuman = room.players.some((p) => p && p.peer);
    if (!hasHuman && now - room.lastActivity > 30 * 60 * 1000) {
      deleteRoom(room);
    }
  }
}

function readJsonBody(req, cb) {
  let size = 0;
  const chunks = [];
  let done = false;
  req.on('data', (c) => {
    if (done) return;
    size += c.length;
    if (size > 64 * 1024) { done = true; cb(new Error('too large')); req.resume(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    if (done) return;
    done = true;
    try { cb(null, chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
    catch (e) { cb(e); }
  });
  req.on('error', (e) => { if (!done) { done = true; cb(e); } });
}
function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function handleApi(req, res, uri) {
  const pathname = uri.pathname;
  const cid = uri.searchParams.get('cid') || '';
  if (pathname === '/api/connect' && req.method === 'POST') {
    const peer = new PollPeer();
    return sendJson(res, 200, { ok: true, cid: peer.id });
  }
  if (pathname === '/api/poll' && req.method === 'GET') {
    const peer = pollPeers.get(cid);
    if (!peer) return sendJson(res, 404, { ok: false, error: 'session expired' });
    peer.lastSeen = Date.now();
    if (peer.queue.length) return sendJson(res, 200, peer.drain());
    let done = false;
    let timer = null;
    const waiter = (msgs) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      sendJson(res, 200, msgs);
    };
    peer.waiter = waiter;
    timer = setTimeout(() => {
      if (peer.waiter === waiter) peer.waiter = null;
      waiter([]);
    }, 3000);
    req.on('close', () => {
      if (peer.waiter === waiter) peer.waiter = null;
      if (timer) clearTimeout(timer);
    });
    return;
  }
  if (pathname === '/api/send' && req.method === 'POST') {
    const peer = pollPeers.get(cid);
    if (!peer) return sendJson(res, 404, { ok: false, error: 'session expired' });
    peer.lastSeen = Date.now();
    return readJsonBody(req, (err, msg) => {
      if (err) return sendJson(res, 400, { ok: false, error: 'bad json' });
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return sendJson(res, 400, { ok: false, error: 'bad message' });
      try { handleMessage(peer, msg); } catch (e) { console.error('poll message error', e); }
      sendJson(res, 200, { ok: true });
    });
  }
  if (pathname === '/api/disconnect' && req.method === 'POST') {
    const peer = pollPeers.get(cid);
    if (peer) peer.close();
    return sendJson(res, 200, { ok: true });
  }
  return sendJson(res, 404, { ok: false, error: 'not found' });
}

const server = http.createServer((req, res) => {
  let uri, pathname;
  try {
    uri = new URL(req.url, 'http://localhost');
    pathname = decodeURIComponent(uri.pathname);
  }
  catch (e) { res.writeHead(400); res.end('bad request'); return; }
  if (pathname.startsWith('/api/')) { handleApi(req, res, uri); return; }
  if (pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, clients: clients.size, phase: 'ready', speed: SPEED, relay: RELAY ? { enabled: true, connected: !!(relay && relay.isConnected()) } : { enabled: false } }));
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, Object.assign({ 'content-type': 'text/plain; charset=utf-8' }, SECURITY_HEADERS));
    res.end('405 Method Not Allowed');
    return;
  }
  const file = STATIC[pathname];
  if (!file) { res.writeHead(404, Object.assign({ 'content-type': 'text/plain; charset=utf-8' }, SECURITY_HEADERS)); res.end('404 Not Found'); return; }
  fs.readFile(path.join(ROOT, file), (err, data) => {
    if (err) { res.writeHead(404, Object.assign({ 'content-type': 'text/plain; charset=utf-8' }, SECURITY_HEADERS)); res.end('404 ' + file); return; }
    const headers = Object.assign({
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store'
    }, SECURITY_HEADERS);
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    res.end(data);
  });
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  const peer = new Peer(socket, req);
  clients.set(peer.id, peer);
});

setInterval(() => {
  for (const peer of clients.values()) {
    if (!peer.alive) { peer.terminate(); continue; }
    peer.alive = false;
    try { peer.socket.write(encodeFrame(Buffer.alloc(0), 0x9)); } catch (e) { peer.terminate(); }
  }
}, 25000).unref();

setInterval(cleanupRooms, 5 * 60 * 1000).unref();
setInterval(() => {
  const now = Date.now();
  for (const peer of Array.from(pollPeers.values())) {
    if (now - peer.lastSeen > 45000) peer.close();
  }
}, 10000).unref();

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') console.error('端口 ' + PORT + ' 已被占用，请设置 PORT 环境变量后重试');
  else console.error(err);
  process.exit(1);
});

if (require.main === module) {
  initRelay();
  server.listen(PORT, HOST, () => {
    console.log('');
    console.log('  老师模拟战 · 联机服务器已启动');
    console.log('  --------------------------------');
    console.log('  本机打开:   http://127.0.0.1:' + PORT + '/');
    if (!RELAY) {
      const nets = os.networkInterfaces();
      for (const name of Object.keys(nets)) {
        for (const net of nets[name] || []) {
          if (net.family === 'IPv4' && !net.internal) console.log('  局域网分享: http://' + net.address + ':' + PORT + '/');
        }
      }
    }
    console.log('  --------------------------------');
    console.log(RELAY ? '  跨网联机已开启：创建房间后把房间号发给好友，好友打开同一个软件输入房间号' : '  创建房间后，把房间号或链接发给另一位玩家');
    console.log('  按 Ctrl+C 停止');
    console.log('');
  });
}

process.on('SIGINT', () => {
  console.log('\n正在关闭…');
  for (const peer of clients.values()) peer.close();
  for (const peer of Array.from(pollPeers.values())) peer.close();
  for (const room of rooms.values()) {
    clearRoomTimer(room);
    for (const p of room.players) {
      if (p && p.peer instanceof RelayPeer) p.peer.send({ type: 'closed', reason: '房主已关闭游戏' });
    }
  }
  if (relay) {
    for (const s of localGuestSessions.values()) {
      try { relay.sendControl({ type: 'leave', clientId: s.clientId, code: s.code }); } catch (e) { /* ignore */ }
    }
    relay.close();
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500);
});

module.exports = { server, rooms, clients, handleMessage };
