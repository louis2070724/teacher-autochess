/* =========================================================
   老师模拟战 · 前端逻辑（浏览器端）
   依赖 engine.js（window.TeacherChess）与 server.js（WebSocket）
   ========================================================= */
(function () {
  'use strict';

  const E = window.TeacherChess;
  if (!E) {
    document.body.innerHTML = '<div style="padding:40px;color:#fff;font-family:sans-serif">引擎加载失败，请刷新页面重试。</div>';
    return;
  }

  const $ = (id) => document.getElementById(id);
  const SESSION_KEY = 'teacher-chess-session-v1';
  const NAME_KEY = 'teacher-chess-name-v1';
  const MODE_KEY = 'teacher-chess-mode-v1';
  const BADGES = [
    [1, '晕', ''], [2, '默', 'b2'], [4, '弱', 'b4'], [8, '慢', 'b8'], [16, '快', 'b16'], [32, '盾', 'b32']
  ];
  const SCREEN_IDS = ['home', 'lobby', 'game'];
  const MODAL_IDS = ['helpModal', 'heroModal', 'equipModal', 'tutorialModal', 'banModal'];

  // ---------- 运行状态 ----------
  let ws = null;
  let poll = null;           // HTTP 长轮询回退：{ cid, active, outbox, sending }
  let wsFallbackTimer = null;
  let wsFailures = 0;
  let connected = false;
  let everConnected = false;
  let reconnectTimer = null;
  let pendingOut = [];
  let dropNotified = false;
  let session = null;          // { roomCode, token, youSlot, practice, name }
  let insideSession = false;   // 是否已真正进入房间（用于自动重连恢复）
  let pendingName = '';
  let currentScreen = 'home';
  let gameState = null;
  let lobbyData = null;
  let gameoverData = null;
  let serverOffset = 0;
  let selectedUid = null;
  let inspectUid = null;
  let battle = null;
  let lastIncomeKey = '';
  let deferredInstallPrompt = null;
  let battleEndTimer = 0;
  let tutorialStep = 0;
  let statsSort = { key: 'dmgDealt', dir: 'desc' };
  let homeMode = 'normal';
  let equipSeenKey = '';
  try { homeMode = E.normalizeMode(localStorage.getItem(MODE_KEY) || 'normal'); } catch (e) { homeMode = 'normal'; }

  function setHomeMode(mode) {
    homeMode = E.normalizeMode(mode);
    try { localStorage.setItem(MODE_KEY, homeMode); } catch (e) { /* ignore */ }
    syncModeUI();
  }
  function syncModeUI() {
    const m = E.getMode(homeMode);
    document.querySelectorAll('[data-action="setMode"]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-mode') === homeMode);
    });
    const hint = $('modeHint');
    if (hint) hint.textContent = m.copiesToUpgrade === 2
      ? '快速对战：只需 2 张同名同星老师即可自动升星，其余规则与正常对战相同。'
      : '正常对战：3 张同名同星老师自动合成升星。';
  }
  function modeNameOf(state) {
    if (!state) return E.getMode('normal').name;
    return state.modeName || E.getMode(state.mode).name;
  }
  function equipOfferKey(roomCode, you) {
    const sel = you && you.equipSelect;
    if (!sel || sel.picked || !sel.offers || !sel.offers.length) return '';
    return String(roomCode || '') + ':' + sel.round + ':' + sel.offers.join(',');
  }

  // =========================================================
  // 工具函数
  // =========================================================
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function firstChar(name) { return Array.from(String(name || '?'))[0] || '?'; }
  function starText(star) { return '★'.repeat(clamp(Number(star) || 1, 1, 3)); }
  function heroColor(heroId) {
    const h = E.getHero(heroId);
    return h && E.SUBJECTS[h.subject] ? E.SUBJECTS[h.subject].color : '#9ab2a6';
  }
  function oddsText(level) {
    const odds = E.getShopOdds(level) || { 1: 1, 2: 0, 3: 0, 4: 0, 5: 0 };
    const parts = [];
    for (const cost of [1, 2, 3, 4, 5]) {
      const p = odds[cost] || 0;
      if (p > 0) parts.push(cost + '费 ' + Math.round(p * 100) + '%');
    }
    return parts.join(' · ');
  }
  function costClass(cost) {
    if (cost >= 5) return ' cost5';
    if (cost === 4) return ' cost4';
    if (cost === 3) return ' cost3';
    if (cost === 2) return ' cost2';
    if (cost === 1) return ' cost1';
    return '';
  }
  // 已占用的装备 = 装备栏里未穿戴的 + 已经穿戴在老师身上的（每位老师最多 2 件）
  function ownedBookCount(you) {
    if (!you) return 0;
    let n = (you.books || []).length;
    for (const u of (you.units || [])) n += E.unitBookIds(u).length;
    return n;
  }
  // 改名/角色标记与羁绊提示共用的学科组长说明
  function leaderBoostText(tr) {
    return tr && tr.leaderBoost ? '（同科组长在阵：学科羁绊效果 +25%）' : '';
  }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function easeOut(p) { return 1 - Math.pow(1 - p, 3); }
  function hexToRgba(hex, alpha) {
    if (typeof hex !== 'string') return 'rgba(255,255,255,' + alpha + ')';
    let h = hex.replace('#', '');
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    if (!/^[0-9a-f]{6}$/i.test(h)) return 'rgba(255,255,255,' + alpha + ')';
    const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
  }

  function toast(text, kind) {
    if (!text) return;
    const root = $('toastRoot');
    if (!root) return;
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = text;
    root.appendChild(el);
    while (root.children.length > 4) root.removeChild(root.firstChild);
    setTimeout(() => { el.classList.add('out'); }, 2600);
    setTimeout(() => { el.remove(); }, 2950);
  }

  function showScreen(name) {
    currentScreen = name;
    for (const id of SCREEN_IDS) {
      const el = $('screen-' + id);
      if (el) el.classList.toggle('hidden', id !== name);
    }
    window.scrollTo(0, 0);
  }

  function hideModals() {
    for (const id of MODAL_IDS) {
      const el = $(id);
      if (el) el.classList.add('hidden');
    }
  }

  function hideGameoverOverlay() {
    const el = $('screen-gameover');
    if (el) el.classList.add('hidden');
  }

  // =========================================================
  // 首页 / 图鉴
  // =========================================================
  function heroTagsHtml(hero) {
    if (!hero) return '';
    let html = '<span class="chip subject">' + esc(hero.subject) + '</span>';
    for (const c of hero.classes || []) html += '<span class="chip">' + esc(c) + '班</span>';
    if (hero.headTeacher) html += '<span class="chip">班主任</span>';
    if (hero.leader) html += '<span class="chip leader">学科组长</span>';
    if (hero.vicePrincipal) html += '<span class="chip vice">副校长</span>';
    if (hero.director) html += '<span class="chip director">年级主任</span>';
    if (hero.principal) html += '<span class="chip director">校长</span>';
    return html;
  }

  function rosterCardHtml(heroId) {
    const hero = E.getHero(heroId);
    if (!hero) return '';
    const color = heroColor(heroId);
    const costCls = costClass(hero.cost);
    return '<button type="button" class="hero-card' + costCls + '" data-hero="' + esc(hero.id) + '" style="--c:' + color + '">' +
      '<div class="hc-top">' +
        '<span class="ava" style="--c:' + color + '">' + esc(hero.avatar) + '</span>' +
        '<div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:3px">' +
          '<div class="hc-name">' + esc(hero.name) + '<span class="cost-badge">' + hero.cost + '费</span></div>' +
          '<div class="hc-tags">' + heroTagsHtml(hero) + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="hc-skill"><b>' + esc(hero.skill.name) + '</b> · ' + esc(hero.tagline) + '</div>' +
    '</button>';
  }

  function fillRoster(containerId) {
    const el = $(containerId);
    if (!el) return;
    el.innerHTML = E.HERO_ORDER.map(rosterCardHtml).join('');
  }

  function fillHelpTraits() {
    const el = $('helpTraits');
    if (!el) return;
    el.innerHTML = E.TRAITS.map((tr) => {
      const tiers = tr.thresholds.map((need, i) => {
        const tier = tr.tiers[i];
        return '<div>' + need + ' 名 · <b>' + esc(tier.name) + '</b>：' + esc(tier.desc) + '</div>';
      }).join('');
      return '<div class="help-trait" style="border-left:3px solid ' + tr.color + ';padding-left:9px">' +
        '<b>' + esc(tr.name) + '</b><div style="margin-top:3px">' + tiers + '</div></div>';
    }).join('');
  }

  function fillHelpBooks() {
    const el = $('helpBooks');
    if (!el) return;
    const all = [];
    for (const b of E.BOOKS) all.push(b);
    const subjects = E.TRAITS.filter((t) => t.kind === 'subject' && E.SUBJECTS[t.subject]).map((t) => t.subject);
    for (const s of subjects) { const b = E.getBook('omni:' + s); if (b) all.push(b); }
    const classes = E.TRAITS.filter((t) => t.kind === 'class').map((t) => t.cls);
    for (const c of classes) { const b = E.getBook('sub:' + c); if (b) all.push(b); }
    el.innerHTML = all.map((b) => {
      const color = b.color || (E.SUBJECTS[b.subject] && E.SUBJECTS[b.subject].color) || '#9ab2a6';
      return '<div class="help-book' + (b.kind ? ' special' : '') + '" style="border-left:3px solid ' + color + '">' +
        '<b>' + esc(b.name) + '</b><span class="help-book-meta">' + (b.kind === 'omni' ? '特殊装备' : b.kind === 'substitute' ? '特殊装备' : b.subject + '学科') + ' · 免费</span>' +
        '<div>' + esc(b.desc) + '</div></div>';
    }).join('');
  }

  function statsFor(heroId, star, boardUnits, books) {
    const hero = E.getHero(heroId);
    const base = E.baseStatsAtStar(heroId, star);
    if (!hero || !base) return { hp: 0, atk: 0, armor: 0, mr: 0, ap: 100, as: 100, skillPct: 0, finalPct: 0, dmgReduce: 0, regen: 0, execute: 0 };
    let hpPct = 0, atkPct = 0, apPct = 0, asPct = 0, skillPct = 0, finalPct = 0, dmgReduce = 0, regen = 0;
    const apply = (mods) => {
      if (!mods) return;
      hpPct += mods.hpPct || 0; atkPct += mods.atkPct || 0;
      apPct += mods.apPct || 0; asPct += mods.asPct || 0;
      skillPct += mods.skillPct || 0; finalPct += mods.finalPct || 0;
      dmgReduce += mods.dmgReducePct || 0; regen += mods.regenPct || 0;
    };
    if (boardUnits && boardUnits.length) {
      const syn = E.computeSynergy(boardUnits);
      apply(syn.teamMods);
      const ctx = E.buildTeacherContext(boardUnits);
      const info = ctx.byHeroId[heroId];
      const classes = info ? info.classes : [];
      for (const c of classes) if (syn.classMods[c]) apply(syn.classMods[c]);
    }
    if (books && books.length) apply(E.computeBookMods(books));
    return {
      hp: Math.round(base.hp * (1 + hpPct / 100)),
      atk: Math.round(base.atk * (1 + atkPct / 100)),
      armor: base.armor,
      mr: base.mr,
      ap: Math.round((1 + apPct / 100) * 100),
      as: Math.round((1 + asPct / 100) * 100),
      skillPct, finalPct, dmgReduce, regen,
      execute: hero.executePct ? hero.executePct[clamp(star, 1, 3) - 1] : 0
    };
  }

  function heroDetailHtml(heroId, star, stats) {
    const hero = E.getHero(heroId);
    if (!hero || !hero.skill) return '';
    const color = heroColor(heroId);
    const st = stats || statsFor(heroId, star, null);
    return '<div class="detail-hero" style="--c:' + color + '">' +
      '<div class="detail-head">' +
        '<span class="ava" style="--c:' + color + '">' + esc(hero.avatar) + '</span>' +
        '<div style="min-width:0">' +
          '<div class="detail-name">' + esc(hero.name) + '<span class="cost-badge">' + hero.cost + '费</span></div>' +
          '<div class="detail-stars">' + starText(star) + ' · ' + ['一', '二', '三'][(star || 1) - 1] + '星</div>' +
        '</div>' +
      '</div>' +
      '<div class="detail-tags">' + heroTagsHtml(hero) + '</div>' +
      '<div class="detail-stats">' +
        '<span>生命 <b>' + st.hp + '</b></span><span>攻击 <b>' + st.atk + '</b></span>' +
        '<span>护甲 <b>' + st.armor + '</b></span><span>魔抗 <b>' + st.mr + '</b></span>' +
        '<span>法强 <b>' + st.ap + '%</b></span><span>攻速 <b>' + st.as + '%</b></span>' +
        ((st.skillPct || st.finalPct) ? '<span>技能增伤 <b>+' + Math.round(st.skillPct || 0) + '%</b></span><span>最终增伤 <b>+' + Math.round(st.finalPct || 0) + '%</b></span>' : '') +
        ((st.dmgReduce || st.regen) ? '<span>受到伤害降低 <b>' + (Math.round((st.dmgReduce || 0) * 10) / 10) + '%</b></span><span>每秒回血 <b>' + (Math.round((st.regen || 0) * 10) / 10) + '%</b></span>' : '') +
        (st.execute ? '<span>残血斩杀线 <b>' + st.execute + '%</b></span>' : '') +
      '</div>' +
      '<div class="detail-skill"><h4>' + esc(hero.skill.name) + '</h4><p>' + esc(E.skillText(hero, star || 1)) + '</p></div>' +
      (hero.passive ? '<div class="detail-skill detail-passive"><h4>' + esc(hero.passive.name) + '</h4><p>' + esc(hero.passive.desc) + '</p></div>' : '') +
    '</div>';
  }

  function openHeroModal(heroId) {
    const body = $('heroModalBody');
    if (!body) return;
    body.innerHTML = heroDetailHtml(heroId, 1, null) +
      '<p class="detail-tip">同名同星老师按模式自动合成升星（正常 3 张 / 快速 2 张）；点击首页「玩法与图鉴」可查看全部羁绊和装备。</p>';
    $('heroModal').classList.remove('hidden');
  }

  function fillHome() {
    $('nameInput').value = localStorage.getItem(NAME_KEY) || '';
    fillRoster('homeRoster');
    fillRoster('helpRoster');
    fillHelpTraits();
    fillHelpBooks();
    fillResumeBar();
    syncModeUI();
    const roomParam = new URLSearchParams(location.search).get('room');
    if (roomParam) {
      $('joinCodeInput').value = String(roomParam).trim().toUpperCase().slice(0, 4);
    }
  }

  // =========================================================
  // 会话持久化
  // =========================================================
  function loadSavedSession() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const s = JSON.parse(raw);
      if (s && s.roomCode && s.token) return s;
    } catch (e) { /* ignore */ }
    return null;
  }
  function saveSession() {
    if (!session) return;
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(session)); } catch (e) { /* ignore */ }
  }
  function clearSession() {
    session = null;
    insideSession = false;
    pendingName = '';
    try { localStorage.removeItem(SESSION_KEY); } catch (e) { /* ignore */ }
    fillResumeBar();
  }
  function fillResumeBar() {
    const bar = $('resumeBar');
    if (!bar) return;
    if (session && session.roomCode) {
      $('resumeRoom').textContent = session.roomCode + (session.practice ? '（练习）' : '') + '（' + E.getMode(session.mode).name + '）';
      bar.classList.remove('hidden');
    } else {
      bar.classList.add('hidden');
    }
  }

  // =========================================================
  // 连接：优先 WebSocket；WS 失败时自动切换 HTTP 长轮询
  // =========================================================
  function updateConnHint() {
    const el = $('connHint');
    if (!el) return;
    if (connected) {
      el.textContent = '服务器已连接 · 输入好友发来的房间号即可加入';
      el.className = 'conn-hint ok';
    } else if (everConnected) {
      el.textContent = '连接已断开，正在自动重连…';
      el.className = 'conn-hint bad';
    } else {
      el.textContent = '正在连接服务器…';
      el.className = 'conn-hint';
    }
  }

  function setConnected(ok) {
    connected = !!ok;
    if (ok) {
      everConnected = true;
      dropNotified = false;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    }
    updateConnHint();
  }

  function notifyDropped() {
    setConnected(false);
    if (session && insideSession && !dropNotified) {
      dropNotified = true;
      toast('与服务器的连接断开，正在重连…', 'error');
    }
  }

  function resumeAndFlush() {
    if (session && insideSession) {
      rawSend({ type: 'resume', roomCode: session.roomCode, token: session.token });
    }
    const queue = pendingOut;
    pendingOut = [];
    for (const msg of queue) rawSend(msg);
  }

  function pollFail(token) {
    if (poll !== token) return;
    token.active = false;
    poll = null;
    notifyDropped();
    scheduleConnect(1500);
  }

  async function pumpOutbox(token) {
    if (token.sending) return;
    token.sending = true;
    try {
      while (poll === token && token.active && token.outbox.length) {
        const msg = token.outbox.shift();
        let res;
        try {
          res = await fetch('/api/send?cid=' + encodeURIComponent(token.cid), {
            method: 'POST',
            cache: 'no-store',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(msg)
          });
        } catch (e) { pollFail(token); return; }
        if (!res.ok) { pollFail(token); return; }
      }
    } finally {
      token.sending = false;
      if (poll === token && token.active && token.outbox.length) pumpOutbox(token);
    }
  }

  async function pollLoop(token) {
    let transient = 0;
    while (poll === token && token.active) {
      let msgs;
      let retryable = true;
      try {
        const res = await fetch('/api/poll?cid=' + encodeURIComponent(token.cid), { cache: 'no-store' });
        if (!res.ok) {
          retryable = res.status >= 500;
          throw new Error('http ' + res.status);
        }
        msgs = await res.json();
      } catch (e) {
        if (poll !== token || !token.active) return;
        // 隧道偶发 502/网络抖动：轮询是幂等的，短暂重试即可恢复
        if (retryable && transient < 3) {
          transient += 1;
          await new Promise((resolve) => setTimeout(resolve, 700));
          continue;
        }
        pollFail(token);
        return;
      }
      transient = 0;
      if (poll !== token || !token.active) return;
      if (Array.isArray(msgs)) {
        for (const msg of msgs) {
          if (!msg || !msg.type) continue;
          try { onMessage(msg); } catch (e) { console.error(e); }
        }
      }
    }
  }

  async function startPolling() {
    if (poll && poll.active) return;
    if (ws && ws.readyState === 1) return;
    if (ws) {
      const old = ws;
      ws = null;
      try { old.close(); } catch (e) { /* ignore */ }
    }
    if (wsFallbackTimer) { clearTimeout(wsFallbackTimer); wsFallbackTimer = null; }
    const token = { cid: '', active: true, outbox: [], sending: false };
    poll = token;
    try {
      const res = await fetch('/api/connect', { method: 'POST', cache: 'no-store' });
      if (!res.ok) throw new Error('http ' + res.status);
      const data = await res.json();
      if (!data || !data.cid) throw new Error('no cid');
      if (poll !== token || !token.active) return;
      token.cid = data.cid;
      wsFailures = 0;
      setConnected(true);
      resumeAndFlush();
      pollLoop(token);
    } catch (e) {
      if (poll !== token) return;
      token.active = false;
      poll = null;
      notifyDropped();
      scheduleConnect(1500);
    }
  }

  function connect() {
    if ((ws && (ws.readyState === 0 || ws.readyState === 1)) || (poll && poll.active)) return;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let sock;
    try {
      sock = new WebSocket(proto + '//' + location.host);
    } catch (e) {
      startPolling();
      return;
    }
    ws = sock;
    if (wsFallbackTimer) clearTimeout(wsFallbackTimer);
    wsFallbackTimer = setTimeout(function () {
      wsFallbackTimer = null;
      if (ws === sock && sock.readyState !== 1) {
        ws = null;
        try { sock.close(); } catch (e) { /* ignore */ }
        startPolling();
      }
    }, 2200);
    sock.onopen = function () {
      if (ws !== sock) return;
      if (wsFallbackTimer) { clearTimeout(wsFallbackTimer); wsFallbackTimer = null; }
      wsFailures = 0;
      setConnected(true);
      resumeAndFlush();
    };
    sock.onmessage = function (ev) {
      if (ws !== sock) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg && msg.type) onMessage(msg);
    };
    sock.onclose = function () {
      if (ws !== sock) return;
      if (wsFallbackTimer) { clearTimeout(wsFallbackTimer); wsFallbackTimer = null; }
      ws = null;
      const wasConnected = connected;
      setConnected(false);
      wsFailures += 1;
      if (poll && poll.active) return;
      if (wasConnected) notifyDropped();
      if (everConnected && wsFailures < 2) scheduleConnect(1200);
      else startPolling();
    };
    sock.onerror = function () {
      try { sock.close(); } catch (e) { /* ignore */ }
    };
  }

  function scheduleConnect(delay) {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      connect();
    }, delay || 1000);
  }

  function rawSend(msg) {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify(msg)); return true; } catch (e) { /* fallthrough */ }
    }
    if (poll && poll.active && poll.cid) {
      poll.outbox.push(msg);
      pumpOutbox(poll);
      return true;
    }
    return false;
  }

  function sendOrQueue(msg) {
    if (rawSend(msg)) return true;
    pendingOut.push(msg);
    scheduleConnect(300);
    return false;
  }

  function send(msg) { return rawSend(msg); }

  // =========================================================
  // 消息分发
  // =========================================================
  function onMessage(msg) {
    switch (msg.type) {
      case 'welcome': onWelcome(msg); break;
      case 'lobby': onLobby(msg); break;
      case 'state': onState(msg); break;
      case 'battle': onBattle(msg); break;
      case 'battleEnd': onBattleEnd(msg); break;
      case 'gameover': onGameover(msg); break;
      case 'toast': toast(msg.text || ''); break;
      case 'error': onError(msg); break;
      case 'closed': onClosed(msg); break;
      case 'pong': break;
      default: break;
    }
  }

  function onWelcome(msg) {
    if (!session || session.roomCode !== msg.roomCode) {
      session = {
        roomCode: msg.roomCode,
        token: msg.token,
        youSlot: msg.youSlot,
        practice: !!msg.practice,
        mode: E.normalizeMode(msg.mode),
        name: pendingName || (session && session.name) || localStorage.getItem(NAME_KEY) || '玩家'
      };
    } else {
      session.token = msg.token;
      session.youSlot = msg.youSlot;
      session.practice = !!msg.practice;
      if (msg.mode) session.mode = E.normalizeMode(msg.mode);
    }
    insideSession = true;
    saveSession();
    fillResumeBar();
    if (msg.resumed) toast('已恢复上一局对局', 'good');
    pendingName = '';
  }

  function onError(msg) {
    const text = (msg && msg.text) || '操作失败';
    toast(text, 'error');
    if (insideSession && session && session.roomCode &&
        (text.indexOf('房间已关闭') >= 0 || text.indexOf('身份校验失败') >= 0 || text.indexOf('无法恢复') >= 0)) {
      hardResetToHome('该对局已失效');
    }
  }

  function onClosed(msg) {
    if (session) toast((msg && msg.reason) || '房间已关闭', 'error');
    hardResetToHome('');
  }

  function hardResetToHome(extraToast) {
    clearSession();
    clearBattle();
    hideBattleEndBanner();
    gameState = null;
    lobbyData = null;
    gameoverData = null;
    selectedUid = null;
    inspectUid = null;
    pendingOut = [];
    equipSeenKey = '';
    hideModals();
    hideGameoverOverlay();
    showScreen('home');
    setGameoverButtonIdle();
    if (extraToast) toast(extraToast, 'error');
    fillResumeBar();
  }

  // =========================================================
  // 首页动作
  // =========================================================
  function playerName() {
    let name = ($('nameInput') && $('nameInput').value || '').trim();
    if (!name) {
      const saved = localStorage.getItem(NAME_KEY);
      if (saved) name = saved;
    }
    if (!name) name = '玩家' + Math.floor(100 + Math.random() * 900);
    name = name.slice(0, 12);
    try { localStorage.setItem(NAME_KEY, name); } catch (e) { /* ignore */ }
    if ($('nameInput')) $('nameInput').value = name;
    return name;
  }

  function enterHomeFromServer() {
    hideModals();
  }

  function doCreate() {
    const name = playerName();
    pendingName = name;
    hideModals();
    enterHomeFromServer();
    if (!sendOrQueue({ type: 'create', name, mode: homeMode })) toast('正在连接服务器，即将自动创建房间…');
  }

  function doPractice() {
    const name = playerName();
    pendingName = name;
    hideModals();
    if (!sendOrQueue({ type: 'practice', name, mode: homeMode })) toast('正在连接服务器，即将进入练习…');
  }

  function doJoin() {
    const input = $('joinCodeInput');
    const code = (input ? input.value : '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(code)) {
      toast('请输入 4 位房间号', 'error');
      if (input) input.focus();
      return;
    }
    const name = playerName();
    pendingName = name;
    hideModals();
    if (!sendOrQueue({ type: 'join', roomCode: code, name })) toast('正在连接服务器，即将加入房间…');
  }

  function doResume() {
    if (!session || !session.roomCode) return;
    insideSession = true;
    pendingName = session.name || playerName();
    hideModals();
    hideGameoverOverlay();
    if (connected) {
      send({ type: 'resume', roomCode: session.roomCode, token: session.token });
    } else {
      scheduleConnect(100);
      toast('正在恢复对局…');
    }
  }

  function copyText(text, okMsg) {
    if (!text) return;
    const done = () => toast(okMsg || '已复制', 'good');
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }
  function fallbackCopy(text, done) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      done();
    } catch (e) {
      toast('复制失败，请手动复制', 'error');
    }
  }
  function roomCodeNow() {
    return (lobbyData && lobbyData.roomCode) || (session && session.roomCode) || '';
  }
  function roomLink() {
    const code = roomCodeNow();
    if (!code) return '';
    const url = new URL(location.href);
    url.search = '';
    url.hash = '';
    url.searchParams.set('room', code);
    if (/\.serveousercontent\.com$/i.test(url.hostname) || /\.serveo\.net$/i.test(url.hostname)) {
      url.searchParams.set('serveo-skip-browser-warning', 'true');
    }
    return url.toString();
  }

  function leaveCurrent(skipConfirm) {
    // 不再使用 confirm（某些移动端/内置浏览器会把同步弹窗吞掉，导致按钮像没反应）
    if (session && connected) {
      send({ type: 'leave' });
    }
    clearSession();
    clearBattle();
    hideBattleEndBanner();
    gameState = null;
    lobbyData = null;
    gameoverData = null;
    selectedUid = null;
    inspectUid = null;
    pendingOut = [];
    equipSeenKey = '';
    hideModals();
    hideGameoverOverlay();
    setGameoverButtonIdle();
    showScreen('home');
    fillResumeBar();
    if (!connected) scheduleConnect(200);
    toast('已离开对局');
  }

  // =========================================================
  // 房间等待
  // =========================================================
  function onLobby(msg) {
    lobbyData = msg;
    if (session) {
      session.youSlot = msg.youSlot;
      session.practice = !!msg.practice;
      if (msg.mode) session.mode = E.normalizeMode(msg.mode);
      saveSession();
    }
    gameoverData = null;
    hideGameoverOverlay();
    $('lobbyCode').textContent = msg.roomCode || '----';
    if ($('lobbyMode')) $('lobbyMode').textContent = msg.modeName || E.getMode(msg.mode).name;
    equipSeenKey = '';
    const bySlot = {};
    for (const p of msg.players || []) bySlot[p.slot] = p;
    let html = '';
    for (let slot = 0; slot < 2; slot++) {
      const p = bySlot[slot];
      if (p) {
        html += '<div class="lobby-player">' +
          '<div class="lp-ava">' + esc(firstChar(p.name)) + '</div>' +
          '<div class="lp-name">' + esc(p.name) +
            (slot === msg.youSlot ? ' <span class="tag">你</span>' : '') + '</div>' +
          '<div class="lp-tag">' + (slot === 0 ? '房主 · ' : '') + (p.connected ? '在线' : '离线') + '</div>' +
        '</div>';
      } else {
        html += '<div class="lobby-player empty">' +
          '<div class="lp-ava">＋</div>' +
          '<div class="lp-name">等待另一位玩家加入…</div>' +
          '<div class="lp-tag">' + (msg.youSlot === 0 ? '分享房间号给好友' : '等待中') + '</div>' +
        '</div>';
      }
    }
    $('lobbyPlayers').innerHTML = html;
    const btn = $('lobbyStartBtn');
    let label = '开始对局', disabled = true;
    if (msg.youSlot !== 0) {
      label = '等待房主开始'; disabled = true;
    } else if (!msg.canStart) {
      label = '等待对手加入'; disabled = true;
    } else {
      label = '开始对局'; disabled = false;
    }
    btn.textContent = label;
    btn.disabled = disabled;
    const hint = $('lobbyHint');
    if (msg.youSlot !== 0) hint.textContent = '已加入房间，等待房主开始游戏';
    else if (!msg.canStart) hint.textContent = '把房间号发给好友，好友打开游戏输入房间号加入';
    else hint.textContent = '两位玩家都已就绪，点击「开始对局」';
    showScreen('lobby');
    fillResumeBar();
  }

  // =========================================================
  // 游戏界面渲染
  // =========================================================
  function onState(msg) {
    if (!session) return;
    insideSession = true;
    gameState = msg;
    serverOffset = (msg.serverNow || Date.now()) - Date.now();
    if (session) {
      session.youSlot = msg.youSlot;
      session.practice = !!msg.practice;
      if (msg.mode) session.mode = E.normalizeMode(msg.mode);
      if (msg.you && msg.you.name) session.name = msg.you.name;
      saveSession();
    }
    // 新状态意味着离开大厅/结算界面
    const cameFromGameover = gameoverData !== null;
    if (msg.phase !== 'gameover') {
      gameoverData = null;
      hideGameoverOverlay();
      setGameoverButtonIdle();
    }
    // 准备阶段：结束战斗层；战斗阶段若来自重连则等待 battle 消息
    if (msg.phase === 'prep' || msg.phase === 'ban') {
      clearBattle();
    } else if (msg.phase === 'battle') {
      if (battle && battle.round !== msg.round) clearBattle();
    } else if (msg.phase === 'gameover') {
      clearBattle();
    }
    // 清理失效选中
    if (selectedUid && !E.findUnit(msg.you.units, selectedUid)) selectedUid = null;
    if (inspectUid && !(msg.opponent && msg.opponent.board && msg.opponent.board.some((u) => u.uid === inspectUid))) inspectUid = null;
    const equipWasOpen = $('equipModal') && !$('equipModal').classList.contains('hidden');
    const seenBefore = equipSeenKey;
    const ekey = equipOfferKey(msg.roomCode, msg.you);
    hideModals();
    if (ekey && msg.phase !== 'ban' && (equipWasOpen || ekey !== seenBefore)) {
      if ($('equipModal')) $('equipModal').classList.remove('hidden');
    }
    equipSeenKey = ekey;
    if (currentScreen === 'lobby') {
      // 从大厅进入对局
      showScreen('game');
    } else {
      showScreen('game');
    }
    renderAll();
    // 回合收入提示（同一回合只提示一次）
    if (msg.phase === 'prep' && msg.you.lastIncome && msg.round > 1) {
      const key = msg.roomCode + ':' + msg.round;
      if (key !== lastIncomeKey) {
        lastIncomeKey = key;
        const inc = msg.you.lastIncome;
        let txt = '第 ' + msg.round + ' 回合 · 收入 +' + inc.total + ' 金币';
        if (inc.extra) txt += ' · 班主任羁绊 +' + inc.extra;
        if (inc.steal) txt += ' · 偷钱 +' + inc.steal;
        if (inc.shopCarried) txt += ' · 商店已保留';
        if (inc.leveledUp) txt += ' · 升级！';
        toast(txt, 'good');
      }
    }
    if (cameFromGameover) setGameoverButtonIdle();
  }

  function onBattle(msg) {
    if (!session) return;
    insideSession = true;
    // 确保界面处于游戏页
    if (currentScreen !== 'game') showScreen('game');
    if (gameState && gameState.you) gameState.you.lastBattle = null;
    startBattle(msg);
    renderStats();
  }

  // 服务端在战斗动画播放完毕后发来的结算播报（之后还会停留一会儿再进入下一轮）
  function onBattleEnd(msg) {
    if (!session || !msg) return;
    const b = battle;
    if (!b) {
      // 极少数情况下客户端刚重连/错过 battle 消息，也要把播报显示出来
      showBattleEndBanner(msg);
      return;
    }
    if (msg.round != null && b.round !== msg.round) return;
    b.result = msg.result || b.result || {};
    b.opponentResult = msg.opponentResult || b.opponentResult || {};
    b.players = msg.players || b.players || [];
    b.endStats = Array.isArray(msg.stats) ? msg.stats : [];
    b.ended = true;
    if (!b.endShown) {
      b.endShown = true;
      b.simTime = b.duration;
      processBattleUntil(b.duration);
    }
    if (b.raf) { cancelAnimationFrame(b.raf); b.raf = 0; }
    updateBattleHud();
    renderHeader();
    renderStats();
    const btn = $('battleSkipBtn');
    if (btn) { btn.disabled = false; btn.textContent = '进入下一回合 ▸'; }
    showBattleEndBanner(msg);
    updateSelectHint();
  }

  function currentStatsSnapshot() {
    if (battle && Array.isArray(battle.endStats)) {
      return { round: battle.round, stats: battle.endStats, data: { result: battle.result || {} } };
    }
    if (gameState && gameState.you && gameState.you.lastBattle) {
      const lb = gameState.you.lastBattle;
      return { round: lb.round, stats: lb.stats || [], data: lb };
    }
    return null;
  }

  function renderStats() {
    const panel = $('statsPanel');
    const title = $('statsTitle');
    if (!panel) return;
    const snap = currentStatsSnapshot();
    if (!snap) {
      if (title) title.textContent = '我方统计';
      panel.innerHTML = '<div class="stats-empty">' + (battle ? '本回合战斗中…结束后更新' : '战斗结束后显示每位老师的伤害、承伤与回复') + '</div>';
      return;
    }
    const key = statsSort.key || 'dmgDealt';
    const asc = statsSort.dir === 'asc';
    const rows = (snap.stats || []).filter((x) => x).slice();
    rows.sort(function (a, b) {
      const av = Number(a[key]) || 0;
      const bv = Number(b[key]) || 0;
      if (av !== bv) return asc ? av - bv : bv - av;
      const ad = Number(a.dmgDealt) || 0;
      const bd = Number(b.dmgDealt) || 0;
      if (ad !== bd) return bd - ad;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });
    function arrow(k) { return k === key ? (asc ? ' ▲' : ' ▼') : ''; }
    let html = '<table class="stats-table"><thead><tr>' +
      '<th class="st-name">老师</th>' +
      '<th data-action="sortStats" data-stat="dmgDealt" title="点击按伤害排序">伤害' + arrow('dmgDealt') + '</th>' +
      '<th data-action="sortStats" data-stat="dmgTaken" title="点击按承伤排序">承伤' + arrow('dmgTaken') + '</th>' +
      '<th data-action="sortStats" data-stat="heal" title="点击按回复排序">回复' + arrow('heal') + '</th>' +
      '</tr></thead><tbody>';
    if (!rows.length) {
      html += '<tr><td colspan="4" class="stats-empty">本回合暂无数据</td></tr>';
    } else {
      for (const r of rows) {
        const hero = E.getHero(r.heroId) || {};
        const nm = (r.isClone ? '分身·' : '') + (r.name || hero.name || '老师');
        html += '<tr' + (r.isClone ? ' class="clone-row"' : '') + '>' +
          '<td class="st-name" title="' + esc(nm) + '">' + esc(nm) + '</td>' +
          '<td>' + Math.round(Number(r.dmgDealt) || 0) + '</td>' +
          '<td>' + Math.round(Number(r.dmgTaken) || 0) + '</td>' +
          '<td>' + Math.round(Number(r.heal) || 0) + '</td>' +
        '</tr>';
      }
    }
    html += '</tbody></table>';
    panel.innerHTML = html;
    if (title) title.textContent = (snap.round ? '第 ' + snap.round + ' 回合 · ' : '') + '我方统计';
  }

  // 独立的结算播报：不随战斗回放层一起被下一轮清掉，保证切后台/动画卡顿时也能看到谁赢了
  function hideBattleEndBanner() {
    if (battleEndTimer) { clearTimeout(battleEndTimer); battleEndTimer = 0; }
    const el = $('battleEndBanner');
    if (el) { el.className = 'battle-end-banner hidden'; el.innerHTML = ''; }
  }

  function showBattleEndBanner(msg) {
    const el = $('battleEndBanner');
    if (!el || !msg) return;
    hideBattleEndBanner();
    const youSlot = msg.youSlot != null ? msg.youSlot : (battle ? battle.youSlot : (session ? session.youSlot : 0));
    const players = msg.players || (battle && battle.players) || [];
    const opp = players.find((p) => p.slot !== youSlot);
    const res = msg.result || {};
    const oppRes = msg.opponentResult || {};
    const winner = msg.winner != null ? msg.winner : (res.winner != null ? res.winner : null);
    let title = '平局！';
    let cls = 'draw';
    const oppName = opp && opp.name ? '「' + opp.name + '」' : '';
    if (winner === youSlot || (res.won && !oppRes.won)) {
      title = '你赢了！'; cls = 'win';
    } else if (winner != null || oppRes.won) {
      title = '对手' + oppName + '赢了！'; cls = 'lose';
    }
    let sub = '第 ' + (msg.round || 0) + ' 回合';
    if (res.streak > 1) sub += ' · 连胜 ' + res.streak;
    else if (res.streak < -1) sub += ' · 连败 ' + Math.abs(res.streak);
    if (res.dmg > 0) sub += ' · 你损失 ' + res.dmg + ' 点生命';
    sub += ' · 右上角已更新统计';
    el.className = 'battle-end-banner ' + cls;
    el.innerHTML = '<div class="beb-title">' + esc(title) + '</div><div class="beb-sub">' + esc(sub) + '</div>';
    const hold = Math.max(1600, Number(msg.holdMs) || 2600);
    battleEndTimer = setTimeout(function () {
      const cur = $('battleEndBanner');
      if (cur) { cur.classList.add('hidden'); cur.innerHTML = ''; }
      battleEndTimer = 0;
    }, hold);
  }

  function renderAll() {
    if (!gameState) return;
    renderHeader();
    renderTraits();
    renderBoard();
    renderBench();
    renderShop();
    renderEquipment();
    renderBan();
    renderDetail();
    renderStats();
    updateSelectHint();
    tickClock();
  }

  function headerTag(p) {
    if (!p) return '';
    const bits = [];
    bits.push('Lv.' + p.level);
    if (p.bot) bits.push('AI');
    if (p.connected === false && !p.bot) bits.push('离线');
    // 连胜/连败只在战斗结束的结算条中展示，避免每轮开场抢跑/闪一下
    if (p.ready) bits.push('已准备');
    return bits.join(' · ');
  }

  function renderHeader() {
    if (!gameState) return;
    const viewer = gameState.youSlot;
    let youP, oppP, youHp, oppHp;
    if (battle && battle.players && battle.players.length) {
      youP = battle.players.find((p) => p.slot === viewer) || gameState.you;
      oppP = battle.players.find((p) => p.slot !== viewer) || gameState.opponent;
      const endedLocally = !!battle.endShown;
      youHp = endedLocally && battle.result && typeof battle.result.hpAfter === 'number'
        ? battle.result.hpAfter
        : (battle.result && typeof battle.result.hpBefore === 'number' ? battle.result.hpBefore : (youP ? youP.hp : 0));
      oppHp = endedLocally && battle.opponentResult && typeof battle.opponentResult.hpAfter === 'number'
        ? battle.opponentResult.hpAfter
        : (battle.opponentResult && typeof battle.opponentResult.hpBefore === 'number' ? battle.opponentResult.hpBefore : (oppP ? oppP.hp : 0));
    } else {
      youP = gameState.you;
      oppP = gameState.opponent;
      youHp = youP ? youP.hp : 0;
      oppHp = oppP ? oppP.hp : 0;
    }
    $('youName').textContent = (youP && youP.name) || (session && session.name) || '你';
    $('youTag').textContent = headerTag(youP);
    $('youTag').title = $('youTag').textContent;
    const youPct = clamp(youHp / E.START_HP * 100, 0, 100);
    $('youHpFill').style.width = youPct + '%';
    $('youHpNum').textContent = String(Math.max(0, Math.round(youHp)));
    $('oppName').textContent = (oppP && oppP.name) || '等待对手';
    $('oppTag').textContent = headerTag(oppP);
    $('oppTag').title = $('oppTag').textContent;
    const oppPct = clamp(oppHp / E.START_HP * 100, 0, 100);
    $('oppHpFill').style.width = oppPct + '%';
    $('oppHpNum').textContent = oppP ? String(Math.max(0, Math.round(oppHp))) : '--';
    $('roundNum').textContent = (battle && battle.round) || gameState.round || 1;
    if ($('modeTag')) $('modeTag').textContent = modeNameOf(gameState);
    if ($('banSummary')) {
      const banned = gameState.you && gameState.you.banned ? gameState.you.banned : [];
      const names = banned.map((id) => { const h = E.getHero(id); return h ? h.name : ''; }).filter(Boolean);
      $('banSummary').textContent = names.length ? '本局禁用：' + names.join('、') : '';
    }
  }

  function heroMatchesTrait(hero, tr) {
    if (!hero || !tr) return false;
    if (tr.kind === 'subject') return hero.subject === tr.subject;
    if (tr.kind === 'class') return (hero.classes || []).indexOf(tr.cls) >= 0;
    if (tr.kind === 'special') {
      if (tr.key === 'management') return !!(hero.director || hero.vicePrincipal || hero.principal);
      if (tr.key === 'headteacher') return !!hero.headTeacher;
      if (tr.key === 'clone' || tr.key === 'steal') {
        // 提示能参与“六人班”的老师：三班（1-3）、八班（8）、九班（9）等已设置 6 人档的班级
        return E.TRAITS.some((t) => t.kind === 'class' && t.thresholds.indexOf(6) >= 0 && (hero.classes || []).indexOf(t.cls) >= 0);
      }
    }
    return false;
  }

  function renderTraits() {
    if (!gameState) return;
    const you = gameState.you;
    const board = E.boardUnitsOf(you.units);
    const syn = E.computeSynergy(board);
    const boardIds = new Set(board.map((u) => u.heroId));

    // 备战席与商店里“马上能补进羁绊”的老师（同名不重复，已在场上的不提示）
    const benchHeroes = [];
    const seenBench = new Set();
    for (const u of (you.units || [])) {
      if (u.zone !== 'bench' || seenBench.has(u.heroId)) continue;
      const h = E.getHero(u.heroId);
      if (h) { benchHeroes.push(h); seenBench.add(u.heroId); }
    }
    const shopHeroes = (you.shop || []).map((id) => E.getHero(id)).filter(Boolean);

    const items = syn.traits.map((tr) => {
      const isActive = tr.active >= 0;
      let need = 0;
      let nextTier = null;
      if (isActive) {
        if (tr.nextThreshold != null) {
          need = Math.max(0, tr.nextThreshold - tr.count);
          nextTier = tr.tiers[tr.active + 1] || null;
        }
      } else {
        need = Math.max(0, tr.thresholds[0] - tr.count);
        nextTier = tr.tiers[0] || null;
      }
      const picks = [];
      const seen = new Set();
      for (const h of benchHeroes) {
        if (seen.has(h.id) || boardIds.has(h.id)) continue;
        if (heroMatchesTrait(h, tr)) { picks.push('备战 ' + h.name); seen.add(h.id); }
      }
      for (const h of shopHeroes) {
        if (seen.has(h.id) || boardIds.has(h.id)) continue;
        if (heroMatchesTrait(h, tr)) { picks.push('商店 ' + h.name); seen.add(h.id); }
      }
      return { tr, isActive, need, nextTier, picks, maxed: isActive && tr.nextThreshold == null };
    });

    const activeItems = items.filter((it) => it.isActive);
    const nearItems = items
      .filter((it) => !it.isActive && it.need === 1)
      .sort((a, b) => a.tr.thresholds[0] - b.tr.thresholds[0]);
    const restItems = items
      .filter((it) => !it.isActive && it.need > 1)
      .sort((a, b) => a.need - b.need || a.tr.thresholds[0] - b.tr.thresholds[0]);
    const upgradeNear = activeItems.filter((it) => !it.maxed && it.need === 1).length;

    const parts = ['已凑成 ' + syn.activeCount + ' 个'];
    if (nearItems.length) parts.push('差 1 人可凑成 ' + nearItems.length + ' 个');
    if (upgradeNear) parts.push('可升级 ' + upgradeNear + ' 个');
    $('synergySummary').textContent = parts.join(' · ');
    $('synergySummary').title = '只统计当前上阵老师，同名老师只算 1 人。学科组长同科在阵时，该学科羁绊效果 +25%。左栏按「已凑成 / 差 1 人可凑成 / 可继续凑成」分组。';
    $('traitActiveCount').textContent = syn.activeCount + ' 已激活';

    function rowHtml(it) {
      const tr = it.tr;
      let cls = 'trait-row';
      let badge;
      let countText;
      let desc;
      if (it.isActive) {
        cls += ' active';
        if (it.maxed) {
          badge = '<span class="t-badge on">已凑成</span>';
          countText = tr.count + '/' + tr.thresholds[tr.active];
          desc = '已满级「' + tr.tier.name + '」：' + tr.tier.desc;
        } else {
          badge = '<span class="t-badge on">已凑成</span>' + (it.need === 1 ? '<span class="t-badge hot">可升级</span>' : '');
          countText = tr.count + '/' + tr.nextThreshold;
          desc = '当前「' + tr.tier.name + '」· 下一档还差 ' + it.need + ' 名：' + it.nextTier.desc;
        }
      } else if (it.need === 1) {
        cls += ' near';
        badge = '<span class="t-badge hot">差1人</span>';
        countText = tr.count + '/' + tr.thresholds[0];
        desc = '还差 1 名 → ' + it.nextTier.name + '：' + it.nextTier.desc;
      } else {
        badge = '<span class="t-badge">差' + it.need + '人</span>';
        countText = tr.count + '/' + tr.thresholds[0];
        desc = '还差 ' + it.need + ' 名 → ' + it.nextTier.name + '：' + it.nextTier.desc;
      }

      const titleLines = tr.thresholds.map((n, i) => n + ' 名 · ' + tr.tiers[i].name + '：' + tr.tiers[i].desc);
      if (tr.leaderBoost) titleLines.unshift('同科组长在阵：该学科羁绊效果 +25%');
      if (it.isActive) titleLines.unshift('已凑成：' + tr.tier.name);
      else titleLines.unshift('当前 ' + tr.count + ' 名，还差 ' + it.need + ' 名');
      if (it.picks.length) titleLines.push('可补：' + it.picks.join('、'));

      let pickHtml = '';
      if (it.picks.length && !it.maxed) {
        const shown = it.picks.slice(0, 2).join(' · ') + (it.picks.length > 2 ? ' +' + (it.picks.length - 2) : '');
        pickHtml = '<div class="t-pick"><b>可补</b>' + esc(shown) + '</div>';
      }
      return '<div class="' + cls + '" style="--c:' + tr.color + '" title="' + esc(titleLines.join('\n')) + '">' +
        '<div class="t-ico">' + esc(tr.icon) + '</div>' +
        '<div class="t-main">' +
          '<div class="t-name">' + esc(tr.name) + badge + '</div>' +
          '<div class="t-desc">' + esc(desc) + '</div>' +
          pickHtml +
        '</div>' +
        '<div class="t-count">' + esc(countText) + '</div>' +
      '</div>';
    }

    let html = '<div class="trait-sec">已凑成 <span>' + activeItems.length + '</span></div>';
    if (activeItems.length) {
      html += activeItems.map(rowHtml).join('');
    } else {
      html += '<div class="trait-empty">还没有凑成任何羁绊，继续上阵老师吧。</div>';
    }
    if (nearItems.length) {
      html += '<div class="trait-sec near-sec">差 1 人可凑成 <span>' + nearItems.length + '</span></div>';
      html += nearItems.map(rowHtml).join('');
    }
    if (restItems.length) {
      html += '<div class="trait-sec">可继续凑成 <span>' + restItems.length + '</span></div>';
      html += restItems.map(rowHtml).join('');
    }
    $('traitPanel').innerHTML = html;
  }

  function boardDisplayPos(pos, side, viewer) {
    const ownRow = pos[0], col = pos[1];
    const globalR = side === 0 ? 7 - ownRow : ownRow;
    const r = viewer === 0 ? globalR : 7 - globalR;
    const c = viewer === 0 ? col : 6 - col;
    return [r, c];
  }

  function makeBoardCells() {
    let html = '';
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 7; c++) {
        const own = r >= 4;
        const cls = 'cell ' + (own ? 'own-half own-cell' : 'opp-half opp-cell') +
          (r === 3 ? ' row3' : '') + (r === 4 ? ' row4' : '');
        html += '<div class="' + cls + '" data-r="' + r + '" data-c="' + c + '"></div>';
      }
    }
    $('boardGrid').innerHTML = html;
  }

  function unitHtml(u, opts) {
    const o = opts || {};
    const hero = E.getHero(u.heroId);
    if (!hero) return '';
    const color = heroColor(u.heroId);
    const star = clamp(Number(u.star) || 1, 1, 3);
    const classes = ['unit'];
    if (o.bench) classes.push('bench');
    if (o.opp) classes.push('opp');
    if (selectedUid === u.uid) classes.push('selected');
    if (inspectUid === u.uid) classes.push('inspected');
    const bookIds = E.unitBookIds(u);
    const bookNames = bookIds.map((id) => { const b = E.getBook(id); return b ? b.name : ''; }).filter(Boolean);
    const title = hero.name + ' · ' + star + '星' + (hero.headTeacher ? ' · ' + hero.headTeacher + '班班主任' : '') +
      (bookNames.length ? ' · 穿戴《' + bookNames.join('》《') + '》' : ' · 未穿戴装备');
    return '<div class="' + classes.join(' ') + '" data-uid="' + esc(u.uid) + '" style="--c:' + color + '" title="' + esc(title) + '">' +
      '<span class="u-star s' + star + '">' + starText(star) + '</span>' +
      (o.bench ? '' : '<span class="u-cost">' + hero.cost + '</span>') +
      (bookIds.length ? '<span class="u-book" title="' + esc(bookNames.join(' / ')) + '">装' + (bookIds.length > 1 ? bookIds.length : '') + '</span>' : '') +
      '<span class="ava u-ava" style="--c:' + color + '">' + esc(hero.avatar) + '</span>' +
      '<span class="u-name">' + esc(hero.name) + '</span>' +
      (o.bench ? '' : '<span class="u-tag">' + esc(hero.subject) + '</span>') +
    '</div>';
  }

  function renderBoard() {
    if (!gameState) return;
    const viewer = gameState.youSlot;
    const cells = $('boardGrid').querySelectorAll('.cell');
    for (const cell of cells) {
      cell.innerHTML = '';
      cell.classList.remove('has-unit');
    }
    const cellAt = (r, c) => $('boardGrid').querySelector('.cell[data-r="' + r + '"][data-c="' + c + '"]');
    const ownBoard = E.boardUnitsOf(gameState.you.units);
    for (const u of ownBoard) {
      const [r, c] = boardDisplayPos(u.pos, viewer, viewer);
      const cell = cellAt(r, c);
      if (!cell) continue;
      cell.innerHTML = unitHtml(u, {});
      cell.classList.add('has-unit');
    }
    const oppBoard = (gameState.opponent && gameState.opponent.board) || [];
    for (const u of oppBoard) {
      const [r, c] = boardDisplayPos(u.pos, 1 - viewer, viewer);
      const cell = cellAt(r, c);
      if (!cell) continue;
      cell.innerHTML = unitHtml(u, { opp: true });
      cell.classList.add('has-unit');
    }
    if (selectedUid) {
      for (let r = 4; r < 8; r++) {
        for (let c = 0; c < 7; c++) {
          const cell = cellAt(r, c);
          if (cell && !cell.classList.contains('has-unit')) {
            cell.innerHTML = '<span class="cell-mark">＋</span>';
          }
        }
      }
    }
    const ownCount = ownBoard.length;
    $('ownBoardTitle').textContent = 'Lv.' + gameState.you.level + ' · ' + ownCount + '/' + gameState.you.level + ' 上阵';
    $('oppBoardTitle').textContent = gameState.opponent
      ? 'Lv.' + gameState.opponent.level + ' · ' + oppBoard.length + '/' + gameState.opponent.level + ' 上阵'
      : '等待对手';
  }

  function benchUnitAt(units, slot) {
    return (units || []).find((u) => u.zone === 'bench' && u.pos && u.pos[0] === slot);
  }

  function renderBench() {
    if (!gameState) return;
    const units = gameState.you.units;
    const bench = E.benchUnitsOf(units);
    let html = '';
    for (let i = 0; i < E.BENCH_SIZE; i++) {
      const u = benchUnitAt(units, i);
      html += '<div class="bench-slot" data-bench="' + i + '" title="' + (u ? '点击移动/交换' : '空位') + '">' +
        (u ? unitHtml(u, { bench: true }) : '<span class="slot-num">' + (i + 1) + '</span>') +
      '</div>';
    }
    $('bench').innerHTML = html;
    $('benchCount').textContent = bench.length + '/' + E.BENCH_SIZE;
  }

  function shopCardHtml(heroId, idx, you, interactive) {
    if (!heroId) {
      return '<div class="shop-card sold"><div class="sold-label">已购买</div></div>';
    }
    const hero = E.getHero(heroId);
    if (!hero) return '';
    const color = heroColor(heroId);
    const block = E.purchaseBlockReason(you.units, heroId, you.banned);
    const blockText = block === 'banned' ? '对方已禁' : (block === 'exclusive' ? '校长互斥' : '');
    const canAfford = you.gold >= hero.cost && !block;
    const up = !block && E.wouldUpgrade(you.units, heroId, you.level, E.needCopies(gameState.mode));
    const costCls = costClass(hero.cost);
    const cls = 'shop-card' + costCls + (canAfford ? '' : ' cant') + (interactive ? '' : ' cant') + (block ? ' banned' : '');
    const skillDesc = E.skillText(hero, 1);
    const meta = hero.subject + ' · ' + (hero.classes || []).map((c) => c + '班').join(' / ');
    const roles = [];
    if (hero.leader) roles.push('学科组长');
    if (hero.vicePrincipal) roles.push('副校长');
    if (hero.director) roles.push('年级主任');
    if (hero.principal) roles.push('校长 · 自动加入人数最多班级');
    if (hero.headTeacher) roles.push(hero.headTeacher + '班班主任');
    return '<div class="' + cls + '" data-buy="' + idx + '" role="button" tabindex="0" style="--c:' + color + '" title="' + esc(hero.name + ' · ' + hero.skill.name + '：' + skillDesc + (block ? ' · ' + (block === 'banned' ? '已被对手禁用，本局无法购买' : '与已拥有的另一位校长互斥，无法购买') : '')) + '">' +
      (block ? '<span class="ban-badge">' + esc(blockText) + '</span>' : (up ? '<span class="up-badge">可升星</span>' : '')) +
      '<div class="sc-head">' +
        '<span class="ava" style="--c:' + color + '">' + esc(hero.avatar) + '</span>' +
        '<div class="sc-main">' +
          '<div class="sc-name">' + esc(hero.name) + '<span class="sc-cost">🪙' + hero.cost + '</span></div>' +
          '<div class="sc-meta">' + esc(meta) + '</div>' +
          (roles.length ? '<div class="sc-role">' + esc(roles.join(' · ')) + '</div>' : '') +
        '</div>' +
      '</div>' +
      '<div class="sc-skill"><b>' + esc(hero.skill.name) + '</b> · ' + esc(skillDesc) + '</div>' +
    '</div>';
  }

  function renderShop() {
    if (!gameState) return;
    const you = gameState.you;
    const prep = gameState.phase === 'prep';
    const battleNow = gameState.phase === 'battle';
    const canBuy = prep || battleNow;
    const freeRefresh = you.freeRefresh || 0;
    const locked = !!you.shopLocked;
    const books = you.books || [];
    const income = you.lastIncome;
    let incText = '';
    if (income) {
      const parts = ['基础' + income.base, '利息' + income.interest];
      if (income.extra) parts.push('班主任+' + income.extra);
      if (income.streak) parts.push('连胜+' + income.streak);
      if (income.steal) parts.push('偷钱+' + income.steal);
      if (income.win) parts.push('胜利+' + income.win);
      incText = '本回合收入 ' + income.total + '（' + parts.join(' + ') + '）';
    }
    const xpPct = you.level >= E.MAX_LEVEL ? 100 : clamp((you.xp / Math.max(1, you.xpNeeded)) * 100, 0, 100);
    const shop = you.shop || [];
    const cards = [];
    for (let i = 0; i < 5; i++) cards.push(shopCardHtml(shop[i] || null, i, you, canBuy));
    const disabledAttrPrep = prep ? '' : ' disabled';
    const readyDisabled = (!prep || you.ready) ? ' disabled' : '';
    const refreshDisabled = (prep && !locked) ? '' : ' disabled';
    const refreshLabel = locked ? '已锁定' : (freeRefresh > 0 ? ('免费刷新 ×' + freeRefresh) : '刷新 -2');
    const refreshTitle = locked ? '商店已锁定，先解锁再刷新' : (freeRefresh > 0 ? '本回合败者补偿：免费刷新一次' : '2 金币刷新商店');
    const shopTitle = '商店概率：' + oddsText(you.level) + (incText ? '｜ ' + incText : '') + (locked ? '｜ 已锁定，卡池保留到下一回合' : '') + (battleNow ? '｜ 战斗中仍可买卡卖卡' : '');
    $('shopBar').innerHTML =
      '<div class="shop-controls" title="' + esc(shopTitle) + '">' +
        '<div class="sc-top">' +
          '<span class="gold-badge" title="' + esc(incText) + '">🪙 ' + you.gold + '</span>' +
          '<span class="lvl-badge">Lv.' + you.level + (you.ready ? ' · 已准备' : '') + (battleNow ? ' · 战斗中' : '') + '</span>' +
        '</div>' +
        '<div class="xp-bar" title="经验 ' + you.xp + '/' + you.xpNeeded + '"><div class="xp-fill" style="width:' + xpPct + '%"></div></div>' +
        '<div class="sc-btns">' +
          '<button class="btn primary small" data-action="buyXp"' + disabledAttrPrep + ' title="4 金币购买 4 点经验">升经验 -4</button>' +
          '<button class="btn small' + (freeRefresh > 0 && !locked ? ' primary' : '') + '" data-action="refresh"' + refreshDisabled + ' title="' + esc(refreshTitle) + '">' + refreshLabel + '</button>' +
        '</div>' +
        '<div class="sc-btns">' +
          '<button class="btn small" data-action="autoArrange"' + disabledAttrPrep + '>一键布阵</button>' +
          '<button class="btn ' + (you.ready ? 'small' : 'primary small') + '" data-action="ready"' + readyDisabled + '>' + (you.ready ? '已准备 ✓' : '准备完成') + '</button>' +
        '</div>' +
        '<div class="sc-btns">' +
          '<button class="btn small' + (you.equipSelect && !you.equipSelect.picked ? ' primary' : '') + '" data-action="openEquip" title="每 3 轮免费选择一次装备；首次刷新免费，之后每次 2 金币">🎁 装备选择' + (you.equipSelect && !you.equipSelect.picked ? '（待选）' : '') + '</button>' +
          '<button class="btn small' + (locked ? ' primary' : '') + '" data-action="toggleLockShop" title="锁定后本轮卡池保留到下一回合；可随时解锁">' + (locked ? '🔒 已锁定' : '🔓 锁定商店') + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="shop-cards">' + (cards.join('') || '<div class="shop-empty">商店空空如也</div>') + '</div>';
    // 展示概率到 title
    const goldBadge = $('shopBar').querySelector('.gold-badge');
    if (goldBadge) goldBadge.title = '本等级商店概率：' + oddsText(you.level) + ' ' + (incText ? '｜ ' + incText : '');
  }

  function equipCardHtml(book, sel, interactive) {
    const can = !!(interactive && sel && !sel.picked && sel.offers && sel.offers.indexOf(book.id) >= 0);
    const color = book.color || (E.SUBJECTS[book.subject] && E.SUBJECTS[book.subject].color) || '#9ab2a6';
    let meta = '固定装备 · ' + book.subject + '学科';
    if (book.kind === 'omni') meta = '特殊装备 · 保留自身学科，同时视为' + book.subject + '学科老师';
    else if (book.kind === 'substitute') meta = '特殊装备 · 保留自身班级，同时兼任' + book.cls + '班';
    return '<div class="book-card' + (book.kind ? ' special' : '') + (can ? '' : ' cant') + '" style="--c:' + color + '">' +
      '<div class="book-icon">' + esc(book.icon || '装') + '</div>' +
      '<div class="book-main">' +
        '<div class="book-name">' + esc(book.name) + '<span class="book-cost">免费</span></div>' +
        '<div class="book-meta">' + esc(meta) + '</div>' +
        '<div class="book-desc">' + esc(book.desc) + '</div>' +
      '</div>' +
      '<button class="btn small' + (can ? ' primary' : '') + '" data-action="pickEquipment" data-book="' + esc(book.id) + '"' + (can ? '' : ' disabled') + '>选择</button>' +
    '</div>';
  }

  function renderEquipment() {
    if (!gameState) return;
    const you = gameState.you;
    const books = you.books || [];
    const owned = ownedBookCount(you);
    const sel = you.equipSelect;
    const interactive = gameState.phase === 'prep' || gameState.phase === 'battle' || !!battle;
    const offersEl = $('equipOffers');
    if (offersEl && sel) {
      const picks = (sel.offers || []).map((id) => E.getBook(id)).filter(Boolean);
      offersEl.innerHTML = picks.map((b) => equipCardHtml(b, sel, interactive)).join('') ||
        '<div class="muted">本轮装备选择为空。</div>';
    }
    const roundEl = $('equipRound');
    if (roundEl && sel) roundEl.textContent = '第 ' + sel.round + ' 回合 · ' + (sel.picked ? '已选择' : '选择 1 件');
    const refreshBtn = $('equipRefreshBtn');
    if (refreshBtn && sel) {
      refreshBtn.disabled = !!sel.picked;
      refreshBtn.textContent = sel.picked ? '已选择' : (sel.freeRefreshUsed ? '刷新装备（2 金币）' : '刷新装备（首次免费）');
    }
    const shelf = $('bookShelf');
    if (shelf) {
      const counts = new Map();
      for (const id of books) counts.set(id, (counts.get(id) || 0) + 1);
      if (!counts.size) {
        shelf.innerHTML = '<span class="book-empty">装备栏为空 · 每 3 轮免费选择一次装备</span>';
      } else {
        shelf.innerHTML = Array.from(counts.entries()).map(([id, n]) => {
          const b = E.getBook(id);
          if (!b) return '';
          return '<span class="book-chip' + (b.kind ? ' special' : '') + '" title="' + esc(b.desc) + '">' + esc(b.icon || '装') + ' ' + esc(b.name) + ' ×' + n + '</span>';
        }).join('');
      }
    }
    const cnt = $('bookCount');
    if (cnt) cnt.textContent = books.length + ' 件未穿戴 / 共 ' + owned + ' 件';
    const openBtn = $('equipOpenBtn');
    if (openBtn) {
      const canPick = gameState.phase !== 'ban' && !!(sel && !sel.picked);
      openBtn.disabled = !canPick;
      openBtn.classList.toggle('primary', canPick);
      openBtn.title = canPick ? '打开本轮的免费装备选择' : '每 3 轮出现一次装备选择机会';
    }
  }

  function banCardHtml(heroId, picked, locked) {
    const hero = E.getHero(heroId);
    if (!hero) return '';
    const color = heroColor(heroId);
    const cls = 'hero-card ban-card' + costClass(hero.cost) + (picked ? ' chosen' : '');
    return '<button type="button" class="' + cls + '" data-action="banTeacher" data-ban-hero="' + esc(heroId) + '" style="--c:' + color + '"' + (locked ? ' disabled' : '') + '>' +
      '<div class="hc-top">' +
        '<span class="ava" style="--c:' + color + '">' + esc(hero.avatar) + '</span>' +
        '<div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:3px">' +
          '<div class="hc-name">' + esc(hero.name) + '<span class="cost-badge">' + hero.cost + '费</span></div>' +
          '<div class="hc-tags">' + heroTagsHtml(hero) + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="hc-skill"><b>' + esc(hero.skill.name) + '</b> · ' + esc(hero.tagline) + '</div>' +
      (picked ? '<span class="ban-chosen">已禁用</span>' : '') +
    '</button>';
  }

  function renderBan() {
    const modal = $('banModal');
    if (!modal) return;
    if (!gameState || gameState.phase !== 'ban' || !gameState.bp) {
      modal.classList.add('hidden');
      return;
    }
    modal.classList.remove('hidden');
    const bp = gameState.bp;
    const myPicks = (gameState.you && gameState.you.banPicks) || [];
    const allPicks = bp.picks || [];
    const isFirst = gameState.youSlot === bp.order[0];
    const locked = !bp.yourTurn || !!bp.youPicked;
    const turnText = bp.yourTurn
      ? (isFirst ? '轮到你先手禁用 1 名老师（血量较高）' : '轮到你后手禁用 1 名老师')
      : (bp.youPicked ? '你已禁用，等待对手选择' : '等待对手先手禁用');
    $('banStepLabel').textContent = '第 5 回合 · 第 ' + bp.step + ' / 2 次禁用 · ' + turnText;
    const allNames = allPicks.map((id) => { const h = E.getHero(id); return '<span class="ban-pick-chip">' + esc(h ? h.name : id) + '</span>'; }).join('');
    $('banPicks').innerHTML = '本局已禁用：' + (allNames || '<span class="muted">尚无</span>') +
      (myPicks.length ? ' <span class="muted">· 你已禁用</span>' : '');
    const candidates = bp.candidates || [];
    $('banGrid').innerHTML = candidates.length
      ? candidates.map((id) => banCardHtml(id, false, locked)).join('')
      : '<p class="muted">没有可以禁用的老师</p>';
    tickClock();
  }

  function unitBookControlsHtml(u) {
    const you = gameState.you;
    const maxSlots = E.MAX_BOOKS_PER_UNIT || 2;
    const slots = E.unitBookIds(u);
    let html = '<div class="detail-book-box">';
    html += '<div class="book-slot"><b>已穿装备（' + slots.length + '/' + maxSlots + '）</b>';
    if (slots.length) {
      for (const id of slots) {
        const b = E.getBook(id);
        if (!b) continue;
        html += '<span class="book-on">🎒《' + esc(b.name) + '》' +
          '<button class="btn tiny ghost" data-action="unequipBook" data-uid="' + esc(u.uid) + '" data-book="' + esc(id) + '" title="卸下这本">卸下</button></span>';
      }
    } else {
      html += '<span class="muted">未穿戴（点击下方装备即可穿戴）</span>';
    }
    html += '</div>';
    const inv = you.books || [];
    if (inv.length) {
      const counts = new Map();
      for (const id of inv) counts.set(id, (counts.get(id) || 0) + 1);
      html += '<div class="book-actions">';
      if (slots.length >= maxSlots) {
        html += '<div class="detail-tip">这位老师已经穿满 ' + maxSlots + ' 件，先卸下一件再更换。</div>';
      } else {
        for (const [id, n] of counts.entries()) {
          const b = E.getBook(id);
          if (!b) continue;
          html += '<button class="btn small book-pick" data-action="equipBook" data-book="' + esc(id) + '" data-uid="' + esc(u.uid) + '" title="' + esc(b.desc) + '">' +
            '穿戴 ' + esc(b.icon || '装') + ' ' + esc(b.name) + (n > 1 ? ' ×' + n : '') + '</button>';
        }
      }
      html += '</div>';
    } else {
      html += '<div class="detail-tip">装备栏里没有未穿戴的装备；每 3 轮会出现一次免费装备选择。</div>';
    }
    html += '</div>';
    return html;
  }

  function renderDetail() {
    if (!gameState) return;
    const panel = $('detailPanel');
    if (!panel) return;
    // 先看选中的己方老师
    if (selectedUid) {
      const u = E.findUnit(gameState.you.units, selectedUid);
      if (u) {
        const hero = E.getHero(u.heroId);
        const board = u.zone === 'board' ? E.boardUnitsOf(gameState.you.units) : null;
        const myBooks = E.unitBookIds(u);
        const stats = statsFor(u.heroId, u.star, board, myBooks);
        const price = E.sellValue(u.heroId, u.star, E.needCopies(gameState.mode));
        const sellDisabled = canTradeNow(true) ? '' : ' disabled';
        panel.innerHTML = heroDetailHtml(u.heroId, u.star, stats) +
          '<div class="detail-actions">' +
            '<button class="btn small" data-action="sell"' + sellDisabled + '>出售 +' + price + ' 金币</button>' +
            '<button class="btn small ghost" data-action="deselect">取消选择</button>' +
          '</div>' +
          unitBookControlsHtml(u) +
          '<p class="detail-tip">' + (u.zone === 'board' ? '已在棋盘上，战力已计入羁绊。' : '在备战席，上场后才会触发羁绊。') +
            (myBooks.length ? ' 已穿戴 ' + myBooks.length + ' 件装备，卸下或出售这位老师时，装备会回到装备栏。' : '') +
            (gameState.phase === 'battle' || battle ? ' 战斗中仍可出售己方老师、调整装备。' : '') + '</p>';
        return;
      }
      selectedUid = null;
    }
    // 再看查看中的对手老师
    if (inspectUid && gameState.opponent && gameState.opponent.board) {
      const ou = gameState.opponent.board.find((x) => x.uid === inspectUid);
      if (ou) {
        const oppBooks = E.unitBookIds(ou);
        const stats = statsFor(ou.heroId, ou.star, gameState.opponent.board, oppBooks);
        const oppBookNames = oppBooks.map((id) => { const b = E.getBook(id); return b ? b.name : ''; }).filter(Boolean);
        panel.innerHTML = heroDetailHtml(ou.heroId, ou.star, stats) +
          '<div class="detail-tip">对手上阵老师 · 仅查看' + (oppBookNames.length ? ' · 穿戴《' + esc(oppBookNames.join('》《')) + '》' : '') + '</div>';
        return;
      }
      inspectUid = null;
    }
    panel.innerHTML = '<div class="detail-empty">' +
      '<p>点击己方老师可查看技能、星级与当前战力，并进入选中状态。</p>' +
      '<p>准备阶段选中后点击空格/备战席即可上阵或换位；战斗中也可点击己方老师出售，商店仍可买卡。</p>' +
      '<p class="detail-tip">' + esc(E.getMode(gameState.mode).name) + '：同名同星 ×' + E.needCopies(gameState.mode) + ' 自动升星；张蝶、陈孟伟 4 费，学科组长 3 费，班主任 2 费，校长王俊成、丁峰 5 费；王俊成和丁峰互斥，同一玩家只能拥有其中一位。第 5 回合开始前血量多的一方先禁 1 名、血量少的一方再禁 1 名，双方已经上场的老师不能被禁；被禁用的老师本局双方刷到都无法购买。每 3 轮免费选择 1 件装备，点己方老师即可穿戴，每位老师最多穿戴 2 件。</p>' +
    '</div>';
  }

  function updateSelectHint() {
    const el = $('selectHint');
    if (!el) return;
    if (!gameState) { el.textContent = ''; return; }
    if (gameState.phase === 'ban') {
      el.textContent = gameState.bp && gameState.bp.yourTurn
        ? '第 5 回合禁用阶段：请在弹窗中禁用 1 名老师'
        : '第 5 回合禁用阶段：等待对手禁用';
      return;
    }
    if (selectedUid) {
      const u = E.findUnit(gameState.you.units, selectedUid);
      const hero = u && E.getHero(u.heroId);
      if (gameState.phase === 'battle' || battle) {
        el.textContent = hero ? ('已选中 ' + hero.name + '：战斗中可出售，再点一次取消') : '已选中老师';
      } else {
        el.textContent = hero ? ('已选中 ' + hero.name + '：点击目标格移动/交换，再点一次取消') : '点击目标格移动/交换';
      }
    } else if (gameState.phase === 'battle' || battle) {
      el.textContent = '自动战斗中…可点击己方老师出售，商店仍可买卡';
    } else if (gameState.you.ready) {
      el.textContent = '已准备，仍可调整阵容（移动/购买/刷新）';
    } else {
      el.textContent = '点击己方老师选中，再点目标格移动/交换';
    }
  }

  function tickClock() {
    if (!gameState) return;
    const fill = $('timerFill'), text = $('timerText'), phase = $('phaseLabel');
    if (!fill || !text || !phase) return;
    if (battle) {
      const total = Math.max(1, battle.duration);
      const remainSim = Math.max(0, battle.duration - (battle.simTime || 0));
      fill.style.width = clamp((remainSim / total) * 100, 0, 100) + '%';
      text.textContent = Math.ceil(remainSim / 1000) + 's';
      phase.textContent = remainSim <= 0.05 ? '结算中…' : '自动战斗';
      return;
    }
    if (gameState.phase === 'ban') {
      const now = Date.now() + serverOffset;
      const remain = Math.max(0, (gameState.deadline || 0) - now);
      const total = Math.max(1, (gameState.prepMs || 20000) / (gameState.speed || 1));
      const secs = Math.ceil(remain / 1000);
      fill.style.width = clamp((remain / total) * 100, 0, 100) + '%';
      text.textContent = secs + 's';
      const step = gameState.bp ? gameState.bp.step : 1;
      phase.textContent = '禁用阶段 ' + step + '/2';
      if ($('banTimer')) $('banTimer').textContent = secs + ' 秒';
    } else if (gameState.phase === 'prep') {
      const now = Date.now() + serverOffset;
      const remain = Math.max(0, (gameState.deadline || 0) - now);
      const total = Math.max(1, (gameState.prepMs || 1) / (gameState.speed || 1));
      fill.style.width = clamp((remain / total) * 100, 0, 100) + '%';
      text.textContent = Math.ceil(remain / 1000) + 's';
      phase.textContent = gameState.you.ready ? '已准备 · 等待对手' : '准备阶段';
    } else if (gameState.phase === 'battle') {
      fill.style.width = '100%';
      text.textContent = '--';
      phase.textContent = '准备战斗…';
    } else {
      fill.style.width = '0%';
      text.textContent = '0s';
      phase.textContent = '对局结束';
    }
  }

  // =========================================================
  // 棋盘 / 备战席交互
  // =========================================================
  function selectOwnUnit(uid) {
    if (selectedUid === uid) {
      selectedUid = null;
    } else {
      selectedUid = uid;
      inspectUid = null;
    }
    renderBoard();
    renderBench();
    renderDetail();
    updateSelectHint();
  }

  function clearSelection() {
    selectedUid = null;
    inspectUid = null;
    if (gameState) {
      renderBoard();
      renderBench();
      renderDetail();
      updateSelectHint();
    }
  }

  function canAct() {
    if (!gameState) return false;
    if (gameState.phase !== 'prep') {
      toast(gameState.phase === 'battle' ? '自动战斗进行中，暂时无法操作' : '现在不能操作');
      return false;
    }
    return true;
  }

  // 买卡、卖卡在准备阶段和战斗过程中都可以进行
  function canTradeNow(silent) {
    if (!gameState) return false;
    const ok = gameState.phase === 'prep' || gameState.phase === 'battle';
    if (!ok && !silent) toast('现在不能买卖老师');
    return ok;
  }

  function onCellClick(cell) {
    if (!gameState) return;
    const inBattle = gameState.phase === 'battle' || !!battle;
    if (!inBattle && gameState.phase !== 'prep') return;
    const r = Number(cell.dataset.r), c = Number(cell.dataset.c);
    const viewer = gameState.youSlot;
    const own = r >= 4;
    if (own) {
      // 棋盘显示坐标 -> 己方原始坐标 [ownRow, col]
      const ownRow = 7 - r;
      const col = viewer === 0 ? c : 6 - c;
      const occ = E.boardUnitsOf(gameState.you.units).find((u) => u.pos[0] === ownRow && u.pos[1] === col);
      if (inBattle) {
        // 战斗中不能移动/上阵，但可以选中己方老师查看并出售
        if (occ) selectOwnUnit(occ.uid);
        return;
      }
      if (!selectedUid) {
        if (occ) selectOwnUnit(occ.uid);
        return;
      }
      if (occ && occ.uid === selectedUid) {
        clearSelection();
        return;
      }
      // 移动/交换
      const mover = selectedUid;
      selectedUid = null;
      inspectUid = null;
      send({ type: 'move', uid: mover, to: { zone: 'board', pos: [ownRow, col] } });
      renderBoard(); renderBench(); renderDetail(); updateSelectHint();
    } else {
      // 对手棋盘：查看详情（战斗中同样可查看）
      const oppBoard = (gameState.opponent && gameState.opponent.board) || [];
      const ou = oppBoard.find((u) => {
        const p = boardDisplayPos(u.pos, 1 - viewer, viewer);
        return p[0] === r && p[1] === c;
      });
      if (ou) {
        selectedUid = null;
        inspectUid = inspectUid === ou.uid ? null : ou.uid;
        renderBoard(); renderBench(); renderDetail(); updateSelectHint();
      }
    }
  }

  function onBenchClick(slotEl) {
    if (!gameState) return;
    const inBattle = gameState.phase === 'battle' || !!battle;
    if (!inBattle && gameState.phase !== 'prep') return;
    const slot = Number(slotEl.dataset.bench);
    const occ = benchUnitAt(gameState.you.units, slot);
    if (inBattle) {
      if (occ) selectOwnUnit(occ.uid);
      return;
    }
    if (!selectedUid) {
      if (occ) selectOwnUnit(occ.uid);
      return;
    }
    if (occ && occ.uid === selectedUid) {
      clearSelection();
      return;
    }
    const mover = selectedUid;
    selectedUid = null;
    inspectUid = null;
    send({ type: 'move', uid: mover, to: { zone: 'bench', pos: [slot] } });
    renderBoard(); renderBench(); renderDetail(); updateSelectHint();
  }

  function onBuyClick(card) {
    if (!gameState) return;
    if (!canTradeNow()) return;
    const idx = Number(card.dataset.buy);
    const you = gameState.you;
    const heroId = you.shop && you.shop[idx];
    if (!heroId) { toast('这个位置已经买过了'); return; }
    const hero = E.getHero(heroId);
    if (!hero) return;
    const block = E.purchaseBlockReason(you.units, heroId, you.banned);
    if (block === 'banned') { toast('这位老师已被对手禁用，本局无法购买', 'error'); return; }
    if (block === 'exclusive') { toast('王俊成和丁峰互斥，同一玩家只能拥有其中一位', 'error'); return; }
    if (you.gold < hero.cost) { toast('金币不足', 'error'); return; }
    send({ type: 'buy', slotIndex: idx });
  }

  // =========================================================
  // 战斗回放
  // =========================================================
  function clearBattle() {
    if (battle) {
      if (battle.raf) cancelAnimationFrame(battle.raf);
      battle = null;
    }
    const layer = $('battleLayer');
    if (layer) layer.classList.add('hidden');
    const tokens = $('battleTokens');
    if (tokens) tokens.innerHTML = '';
    const skillFeed = $('skillFeed');
    if (skillFeed) skillFeed.innerHTML = '';
    const hud = $('battleHud');
    if (hud) { hud.className = 'battle-hud'; hud.innerHTML = ''; }
    const skip = $('battleSkipBtn');
    if (skip) { skip.disabled = false; skip.textContent = '跳过动画 ▸'; }
    const canvas = $('fxCanvas');
    if (canvas) {
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    if (gameState && currentScreen === 'game') updateSelectHint();
  }

  function startBattle(msg) {
    if (!msg || !msg.playback) return;
    const playback = msg.playback;
    const prevState = gameState;
    const youSlot = msg.youSlot != null ? msg.youSlot : (session ? session.youSlot : 0);
    const speed = Math.max(0.25, Number(msg.speed) || (prevState && prevState.speed) || 1);
    const duration = Math.max(800, Number(playback.durationMs) || 800);
    const elapsedWall = Math.max(0, Number(msg.elapsedMs) || 0);
    // 清理上一场战斗的 DOM / rAF
    clearBattle();
    hideBattleEndBanner();

    const b = {
      viewer: youSlot,
      youSlot,
      round: msg.round || (prevState && prevState.round) || 1,
      playback,
      duration,
      speed,
      frames: playback.frames || [],
      events: playback.events || [],
      meta: playback.meta || [],
      result: msg.result || {},
      opponentResult: msg.opponentResult || {},
      players: msg.players || [],
      recvPerf: performance.now(),
      startSim: Math.min(duration, elapsedWall * speed),
      simTime: 0,
      frameIdx: 0,
      eventIdx: 0,
      tokenEls: new Map(),
      metaById: new Map(),
      centers: null,
      cellW: 46,
      cellH: 46,
      effects: [],
      raf: 0,
      endShown: false,
      skipped: false,
      ended: false,
      endStats: null,
      canvasW: 0,
      canvasH: 0,
      ctx: null
    };
    b.simTime = b.startSim;
    // 跳过早于本次恢复时间点的事件
    b.eventIdx = upperBoundByTime(b.events, b.startSim);
    battle = b;

    const layer = $('battleLayer');
    layer.classList.remove('hidden');
    setupBattleTokens();
    measureBattle();
    // 定位到当前时间对应的帧
    b.frameIdx = frameIndexAt(b.frames, b.startSim);
    const initFrame = b.frames[b.frameIdx] || { t: 0, units: [] };
    applyBattleFrame(initFrame, true);
    updateBattleHud();
    renderHeader();
    updateSelectHint();
    tickClock();

    b.raf = requestAnimationFrame(battleLoop);
  }

  function upperBoundByTime(arr, t) {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((arr[mid].t || 0) <= t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  function frameIndexAt(frames, t) {
    let idx = 0;
    for (let i = 0; i < frames.length; i++) {
      if ((frames[i].t || 0) <= t) idx = i; else break;
    }
    return idx;
  }

  function setupBattleTokens() {
    const b = battle;
    if (!b) return;
    const container = $('battleTokens');
    container.innerHTML = '';
    b.tokenEls = new Map();
    b.metaById = new Map();
    for (const m of b.meta) {
      b.metaById.set(m.uid, m);
      const hero = E.getHero(m.heroId) || { name: m.name || m.heroId, avatar: '?', subject: '语文' };
      const color = heroColor(m.heroId);
      const sideClass = m.side === b.viewer ? 'side-you' : 'side-foe';
      const el = document.createElement('div');
      el.className = 'battle-token ' + sideClass + (m.isClone ? ' clone' : '');
      el.dataset.uid = m.uid;
      el.style.setProperty('--c', color);
      const star = clamp(Number(m.star) || 1, 1, 3);
      el.innerHTML =
        '<span class="bt-star">' + starText(star) + '</span>' +
        '<span class="bt-side-mark"></span>' +
        '<span class="ava bt-ava" style="--c:' + color + '">' + esc(hero.avatar) + '</span>' +
        '<span class="bt-name">' + (m.isClone ? '分身·' : '') + esc(hero.name) + '</span>' +
        '<div class="bt-bars"><div class="bt-hp"><i></i></div><div class="bt-mana"><i></i></div></div>' +
        '<div class="bt-status"></div>' +
        '<div class="bt-shield hidden"></div>';
      container.appendChild(el);
      b.tokenEls.set(m.uid, {
        el,
        hp: el.querySelector('.bt-hp > i'),
        mana: el.querySelector('.bt-mana > i'),
        status: el.querySelector('.bt-status'),
        shield: el.querySelector('.bt-shield'),
        badgeSig: ''
      });
    }
  }

  function measureBattle() {
    const b = battle;
    if (!b) return;
    const layer = $('battleLayer');
    const grid = $('boardGrid');
    const canvas = $('fxCanvas');
    if (!layer || !grid || !canvas) return;
    const layerRect = layer.getBoundingClientRect();
    const centers = Array.from({ length: 8 }, function () { return Array(7).fill(null); });
    let cellW = 46, cellH = 46;
    const cells = grid.querySelectorAll('.cell');
    for (const cell of cells) {
      const r = Number(cell.dataset.r), c = Number(cell.dataset.c);
      const rect = cell.getBoundingClientRect();
      centers[r][c] = {
        x: rect.left - layerRect.left + rect.width / 2,
        y: rect.top - layerRect.top + rect.height / 2
      };
      if (rect.width > 0) { cellW = rect.width; cellH = rect.height; }
    }
    b.centers = centers;
    b.cellW = cellW;
    b.cellH = cellH;
    layer.style.setProperty('--bt-w', Math.max(34, Math.min(78, cellW * 0.93)) + 'px');
    const w = layer.clientWidth, h = layer.clientHeight;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(w * dpr));
    canvas.height = Math.max(1, Math.round(h * dpr));
    b.canvasW = w;
    b.canvasH = h;
    const ctx = canvas.getContext('2d');
    b.ctx = ctx;
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (b.frameIdx != null && b.frames && b.frames[b.frameIdx]) {
      // 重新套用当前帧，刷新因布局变化而偏移的 token 位置
      applyBattleFrame(b.frames[b.frameIdx]);
    }
  }

  function cellCenter(r, c) {
    const b = battle;
    if (!b || !b.centers) return null;
    if (r < 0 || r >= 8 || c < 0 || c >= 7) return null;
    return b.centers[r][c];
  }

  function toDisplayPos(pos) {
    const b = battle;
    const v = b ? b.viewer : 0;
    const r = pos[0], c = pos[1];
    return v === 0 ? [r, c] : [7 - r, 6 - c];
  }

  function displayCenterFor(globalPos) {
    if (!globalPos) return null;
    const p = toDisplayPos(globalPos);
    return cellCenter(p[0], p[1]);
  }

  function applyBattleFrame(frame, instant) {
    const b = battle;
    if (!b || !frame) return;
    const alive = new Set();
    for (const t of b.tokenEls.values()) {
      if (instant) t.el.classList.add('instant');
    }
    for (const row of (frame.units || [])) {
      const uid = row[0], r = row[1], c = row[2], hp = row[3], maxHp = row[4];
      const mana = row[5], maxMana = row[6], shield = row[7], flags = row[8] || 0;
      const t = b.tokenEls.get(uid);
      if (!t) continue;
      alive.add(uid);
      t.el.style.display = '';
      const dp = toDisplayPos([r, c]);
      const ctr = cellCenter(dp[0], dp[1]);
      if (ctr) {
        t.el.style.left = ctr.x + 'px';
        t.el.style.top = ctr.y + 'px';
      }
      t.hp.style.width = clamp(maxHp > 0 ? hp / maxHp * 100 : 0, 0, 100) + '%';
      t.mana.style.width = clamp(maxMana > 0 ? mana / maxMana * 100 : 0, 0, 100) + '%';
      t.shield.classList.toggle('hidden', !(flags & 32));
      const active = BADGES.filter((bd) => (flags & bd[0]) !== 0);
      const sig = active.map((bd) => bd[0]).join(',');
      if (sig !== t.badgeSig) {
        t.badgeSig = sig;
        t.status.innerHTML = active.map((bd) => '<span class="bt-badge ' + bd[2] + '">' + bd[1] + '</span>').join('');
      }
    }
    for (const t of b.tokenEls.values()) {
      if (!alive.has(t.el.dataset.uid)) t.el.style.display = 'none';
    }
    if (instant) {
      const cur = b;
      requestAnimationFrame(function () {
        if (battle !== cur) return;
        for (const t of cur.tokenEls.values()) t.el.classList.remove('instant');
      });
    }
  }

  function updateBattleHud() {
    const b = battle;
    const hud = $('battleHud');
    if (!b || !hud) return;
    if (!b.endShown) {
      hud.className = 'battle-hud';
      hud.innerHTML = '<span class="hud-dot"></span>第 ' + b.round + ' 回合 · 自动战斗中…';
      return;
    }
    const won = !!(b.result && b.result.won);
    const lost = !won && !!(b.opponentResult && b.opponentResult.won);
    // 明确说出谁赢了：优先展示对手名字
    const opp = (b.players || []).find((p) => p.slot !== b.youSlot);
    let who = '平局！';
    let cls = '';
    if (won) { who = '你赢了！'; cls = 'result-win'; }
    else if (lost) { who = '对手' + (opp && opp.name ? '「' + opp.name + '」' : '') + '赢了！'; cls = 'result-lose'; }
    const extra = b.skipped ? '跳过动画 · ' : '';
    const streak = b.result && typeof b.result.streak === 'number' ? b.result.streak : 0;
    const streakTxt = streak > 0 ? ' · 连胜 ' + streak : (streak < 0 ? ' · 连败 ' + Math.abs(streak) : '');
    const tail = b.ended ? ' · 即将进入下一回合' : ' · 即将播报…';
    hud.className = 'battle-hud ' + cls;
    hud.innerHTML = extra + '第 ' + b.round + ' 回合 · ' + who + streakTxt + tail;
  }

  function battleLoop(now) {
    const b = battle;
    if (!b) return;
    const elapsed = now - b.recvPerf;
    const simWall = b.startSim + elapsed * b.speed;
    const limit = Math.min(simWall, b.duration);
    b.simTime = limit;
    processBattleUntil(limit);
    if (limit >= b.duration - 0.01 && !b.endShown) {
      b.endShown = true;
      updateBattleHud();
      renderHeader();
      const btn = $('battleSkipBtn');
      if (btn) { btn.disabled = true; btn.textContent = '即将播报…'; }
    }
    drawBattleEffects(now);
    b.raf = requestAnimationFrame(battleLoop);
  }

  function processBattleUntil(limit) {
    const b = battle;
    if (!b) return;
    // 帧
    let idx = b.frameIdx;
    while (idx + 1 < b.frames.length && (b.frames[idx + 1].t || 0) <= limit) idx++;
    if (idx !== b.frameIdx) {
      b.frameIdx = idx;
      applyBattleFrame(b.frames[idx]);
    }
    // 事件
    while (b.eventIdx < b.events.length && (b.events[b.eventIdx].t || 0) <= limit) {
      handleBattleEvent(b.events[b.eventIdx]);
      b.eventIdx++;
    }
  }

  function skipBattleLocal() {
    const b = battle;
    if (!b) return;
    const btn = $('battleSkipBtn');
    // 战斗播报已经出现：再点一次，让服务端跳过停留、立即进入下一回合
    if (b.ended) {
      if (btn) { btn.disabled = true; btn.textContent = '进入下一回合…'; }
      send({ type: 'skip' });
      return;
    }
    if (b.skipped) return;
    b.skipped = true;
    b.eventIdx = b.events.length;
    b.startSim = b.duration - (performance.now() - b.recvPerf) * b.speed;
    b.effects = [];
    if (btn) { btn.disabled = true; btn.textContent = '即将播报…'; }
    send({ type: 'skip' });
  }

  // ---------- 战斗事件与特效 ----------
  function spawnFloatPop(text, displayPos, cls) {
    const b = battle;
    if (!b || !text) return;
    const ctr = cellCenter(displayPos[0], displayPos[1]);
    if (!ctr) return;
    const el = document.createElement('div');
    el.className = 'float-pop ' + (cls || 'phys');
    el.textContent = text;
    el.style.left = (ctr.x + (Math.random() * 18 - 9)) + 'px';
    el.style.top = (ctr.y - 8 + (Math.random() * 8 - 4)) + 'px';
    $('battleTokens').appendChild(el);
    setTimeout(function () { el.remove(); }, 1000);
  }

  function spawnDeathBurst(displayPos) {
    const b = battle;
    if (!b) return;
    const ctr = cellCenter(displayPos[0], displayPos[1]);
    if (!ctr) return;
    const el = document.createElement('div');
    el.className = 'death-burst';
    el.style.left = ctr.x + 'px';
    el.style.top = ctr.y + 'px';
    $('battleTokens').appendChild(el);
    setTimeout(function () { el.remove(); }, 620);
  }

  function spawnSkillBanner(ev) {
    const b = battle;
    if (!b || !ev || !ev.skill) return;
    const meta = b.metaById.get(ev.src) || {};
    const hero = E.getHero(meta.heroId) || { name: meta.name || '老师', avatar: '?', subject: '' };
    const displayName = (meta.isClone ? '分身·' : '') + hero.name;
    const side = meta.side === b.viewer ? 'side-you' : 'side-foe';
    const color = ev.color || heroColor(meta.heroId);
    const speed = Math.max(0.25, b.speed || 1);

    // 1) 屏幕上方的醒目播报：老师 + 技能名。最多同时堆 3 条，保证不遮挡战场太久。
    const feed = $('skillFeed');
    if (feed) {
      while (feed.children.length >= 3) feed.removeChild(feed.firstChild);
      const banner = document.createElement('div');
      banner.className = 'skill-banner ' + side;
      banner.style.setProperty('--c', color);
      banner.innerHTML =
        '<span class="sb-tag">技能</span>' +
        '<span class="ava sb-ava" style="--c:' + color + '">' + esc(hero.avatar) + '</span>' +
        '<span class="sb-hero">' + esc(displayName) + '</span>' +
        '<span class="sb-skill">' + esc(ev.skill) + '</span>';
      feed.appendChild(banner);
      setTimeout(function () { banner.remove(); }, Math.max(900, 1700 / speed));
    }

    // 2) 施法者头顶：老师名 + 技能名，每一次施法都会出现在本人头上。
    const ctr = ev.srcPos ? displayCenterFor(ev.srcPos) : null;
    if (ctr) {
      const el = document.createElement('div');
      el.className = 'skill-callout ' + side;
      el.style.setProperty('--c', color);
      el.style.left = ctr.x + 'px';
      el.style.top = Math.max(50, ctr.y - b.cellH * 0.82) + 'px';
      el.innerHTML = '<b>' + esc(displayName) + '</b><i>' + esc(ev.skill) + '</i>';
      $('battleTokens').appendChild(el);
      setTimeout(function () { el.remove(); }, Math.max(700, 1400 / speed));
    }

    // 3) 施法者头像高亮一下，方便把技能和老师对上号。
    const tk = b.tokenEls.get(ev.src);
    if (tk) {
      tk.el.classList.remove('casting');
      void tk.el.offsetWidth;
      tk.el.classList.add('casting');
      setTimeout(function () { tk.el.classList.remove('casting'); }, Math.max(320, 650 / speed));
    }
  }

  function pushFx(kind, extra, delay) {
    const b = battle;
    if (!b) return;
    const fx = Object.assign({
      kind: kind,
      color: (extra && extra.color) || '#ffd166',
      start: performance.now(),
      dur: Math.max(160, 430 / b.speed),
      delay: delay || 0
    }, extra);
    b.effects.push(fx);
    return fx;
  }

  function addSkillEffects(ev) {
    const b = battle;
    if (!b) return;
    const color = ev.color || '#ffd166';
    const src = ev.srcPos ? displayCenterFor(ev.srcPos) : null;
    const targets = (ev.targets || []).map(displayCenterFor).filter(Boolean);
    const center = ev.center ? displayCenterFor(ev.center) : (targets[0] || null);
    const dur = Math.max(160, 400 / b.speed);
    const push = (kind, extra, delay) => pushFx(kind, Object.assign({ color: color }, extra), delay);
    switch (ev.kind) {
      case 'single':
        if (src && targets[0]) {
          push('projectile', { from: src, to: targets[0] });
          push('impact', { center: targets[0], radiusPx: b.cellW * 0.65 }, dur * 0.72);
        }
        break;
      case 'multi':
        targets.forEach(function (t, i) {
          if (src) push('projectile', { from: src, to: t }, i * 55);
          push('impact', { center: t, radiusPx: b.cellW * 0.5 }, i * 55 + dur * 0.72);
        });
        break;
      case 'aoe':
        if (center) {
          const rad = ev.radius || 1;
          push('aoe', { center: center, radiusCells: rad, cellW: b.cellW });
          push('impact', { center: center, radiusPx: b.cellW * (rad + 0.55), color: color }, dur * 0.4);
        }
        break;
      case 'heal':
        if (targets.length) {
          targets.forEach(function (t, i) {
            push('heal', { center: t, color: '#7ef0b0' }, i * 80);
          });
        } else if (center) {
          push('heal', { center: center, color: '#7ef0b0' });
        }
        break;
      case 'chain': {
        const pts = [src].concat(targets).filter(Boolean);
        if (pts.length >= 2) push('chain', { points: pts, color: color });
        break;
      }
      default:
        if (center) push('impact', { center: center, radiusPx: b.cellW * 0.6 });
    }
  }

  function handleBattleEvent(ev) {
    if (!battle) return;
    switch (ev.type) {
      case 'skill':
        spawnSkillBanner(ev);
        addSkillEffects(ev);
        break;
      case 'dmg':
        if (ev.amt > 0) {
          const dp = toDisplayPos([ev.r, ev.c]);
          spawnFloatPop('-' + Math.round(ev.amt), dp, ev.dtype === 'phys' ? 'phys' : 'mag');
        }
        break;
      case 'heal':
        if (ev.amt > 0) spawnFloatPop('+' + Math.round(ev.amt), toDisplayPos([ev.r, ev.c]), 'heal');
        break;
      case 'regen':
        if (ev.amt > 0) spawnFloatPop('+' + Math.round(ev.amt), toDisplayPos([ev.r, ev.c]), 'regen');
        break;
      case 'execute':
        spawnFloatPop('斩杀!', toDisplayPos([ev.r, ev.c]), 'execute');
        break;
      case 'revive':
        spawnFloatPop('时空逆转 · 复活!', toDisplayPos([ev.r, ev.c]), 'revive');
        break;
      case 'shield':
        if (ev.amt > 0) spawnFloatPop('盾 +' + Math.round(ev.amt), toDisplayPos([ev.r, ev.c]), 'shield');
        break;
      case 'status':
        spawnFloatPop(ev.text, toDisplayPos([ev.r, ev.c]), 'status');
        break;
      case 'death': {
        const dp = toDisplayPos([ev.r, ev.c]);
        const t = battle.tokenEls.get(ev.uid);
        if (t) t.el.style.display = 'none';
        spawnDeathBurst(dp);
        break;
      }
      default: break;
    }
  }

  function drawBattleEffects(now) {
    const b = battle;
    if (!b || !b.ctx) return;
    const ctx = b.ctx;
    ctx.clearRect(0, 0, b.canvasW, b.canvasH);
    if (!b.effects.length) return;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = b.effects.length - 1; i >= 0; i--) {
      const fx = b.effects[i];
      const elapsed = now - fx.start - (fx.delay || 0);
      if (elapsed < 0) continue;
      const p = Math.min(1, elapsed / fx.dur);
      if (p >= 1) { b.effects.splice(i, 1); continue; }
      drawFx(ctx, fx, p, b);
    }
    ctx.restore();
  }

  function drawFx(ctx, fx, p, b) {
    const color = fx.color || '#ffd166';
    if (fx.kind === 'projectile' && fx.from && fx.to) {
      const q = Math.max(0, p - 0.28);
      const tx = lerp(fx.from.x, fx.to.x, p), ty = lerp(fx.from.y, fx.to.y, p);
      const qx = lerp(fx.from.x, fx.to.x, q), qy = lerp(fx.from.y, fx.to.y, q);
      ctx.save();
      ctx.strokeStyle = hexToRgba(color, 0.55 * (1 - p * 0.4));
      ctx.lineWidth = Math.max(1.5, b.cellW * 0.07);
      ctx.lineCap = 'round';
      ctx.shadowColor = color;
      ctx.shadowBlur = 14;
      ctx.beginPath(); ctx.moveTo(qx, qy); ctx.lineTo(tx, ty); ctx.stroke();
      ctx.fillStyle = hexToRgba('#ffffff', 0.95 * (1 - p * 0.4));
      ctx.beginPath(); ctx.arc(tx, ty, Math.max(2, b.cellW * 0.08), 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    } else if (fx.kind === 'impact' || fx.kind === 'ring') {
      const rad = fx.radiusPx * (0.25 + 0.75 * easeOut(p));
      ctx.save();
      ctx.strokeStyle = hexToRgba(color, 0.85 * (1 - p));
      ctx.lineWidth = Math.max(1.2, b.cellW * 0.065 * (1 - p * 0.6));
      ctx.shadowColor = color;
      ctx.shadowBlur = 10;
      ctx.beginPath(); ctx.arc(fx.center.x, fx.center.y, rad, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    } else if (fx.kind === 'aoe' && fx.center) {
      const radius = (0.25 + (fx.radiusCells + 0.35) * easeOut(p)) * fx.cellW;
      const c = fx.center;
      ctx.save();
      const grad = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, Math.max(1, radius));
      grad.addColorStop(0, hexToRgba(color, 0.38 * (1 - p)));
      grad.addColorStop(0.65, hexToRgba(color, 0.14 * (1 - p)));
      grad.addColorStop(1, hexToRgba(color, 0));
      ctx.fillStyle = grad;
      ctx.beginPath(); ctx.arc(c.x, c.y, radius, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = hexToRgba(color, 0.8 * (1 - p));
      ctx.lineWidth = Math.max(1.2, fx.cellW * 0.06 * (1 - p * 0.6));
      ctx.shadowColor = color;
      ctx.shadowBlur = 12;
      ctx.beginPath(); ctx.arc(c.x, c.y, radius, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    } else if (fx.kind === 'heal' && fx.center) {
      const c = fx.center;
      const y = c.y - 16 * easeOut(p);
      const a = 1 - p;
      ctx.save();
      ctx.strokeStyle = hexToRgba(color, 0.8 * a);
      ctx.lineWidth = Math.max(1.5, fx.cellW * 0.07);
      ctx.shadowColor = color;
      ctx.shadowBlur = 10;
      ctx.beginPath(); ctx.arc(c.x, c.y, (0.25 + 0.4 * easeOut(p)) * fx.cellW, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(c.x - 5, y); ctx.lineTo(c.x + 5, y);
      ctx.moveTo(c.x, y - 5); ctx.lineTo(c.x, y + 5);
      ctx.stroke();
      ctx.restore();
    } else if (fx.kind === 'chain' && fx.points && fx.points.length >= 2) {
      if (!fx.jagged) {
        const jag = [];
        for (let i = 0; i < fx.points.length - 1; i++) {
          const a = fx.points[i], z = fx.points[i + 1];
          const dx = z.x - a.x, dy = z.y - a.y;
          const len = Math.max(1, Math.hypot(dx, dy));
          const nx = -dy / len, ny = dx / len;
          const pts = [a];
          for (let k = 1; k <= 3; k++) {
            const t = k / 4;
            const off = (Math.random() * 2 - 1) * Math.min(14, len * 0.12);
            pts.push({ x: lerp(a.x, z.x, t) + nx * off, y: lerp(a.y, z.y, t) + ny * off });
          }
          pts.push(z);
          jag.push(pts);
        }
        fx.jagged = jag;
      }
      const a = (1 - p) * 0.95;
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.shadowColor = color;
      ctx.shadowBlur = 16;
      for (const pass of [0, 1]) {
        ctx.strokeStyle = pass === 0 ? hexToRgba(color, 0.75 * a) : hexToRgba('#ffffff', 0.9 * a);
        ctx.lineWidth = pass === 0 ? Math.max(2, b.cellW * 0.1) : Math.max(1, b.cellW * 0.035);
        for (const pts of fx.jagged) {
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k].x, pts[k].y);
          ctx.stroke();
        }
      }
      ctx.restore();
    }
  }

  // =========================================================
  // 结算
  // =========================================================
  function setGameoverButtonIdle() {
    const btn = $('rematchBtn');
    if (!btn) return;
    btn.disabled = false;
    btn.textContent = '再来一局';
    btn.classList.add('primary');
  }

  function onGameover(msg) {
    if (!session) return;
    insideSession = true;
    gameoverData = msg;
    clearBattle();
    // 用终局数据刷新底层界面（血条等），再盖上结算层
    if (session) {
      if (msg.mode) session.mode = E.normalizeMode(msg.mode);
      if (msg.modeName) session.modeName = msg.modeName;
    }
    if (gameState) {
      gameState.phase = 'gameover';
      if (msg.mode) gameState.mode = E.normalizeMode(msg.mode);
      if (msg.modeName) gameState.modeName = msg.modeName;
      const players = msg.players || [];
      const you = players.find((p) => p.slot === msg.youSlot);
      const opp = players.find((p) => p.slot !== msg.youSlot);
      if (you) { gameState.you.hp = you.hp; gameState.you.level = you.level; gameState.you.streak = you.streak; gameState.you.ready = false; }
      if (opp && gameState.opponent) { gameState.opponent.hp = opp.hp; gameState.opponent.level = opp.level; gameState.opponent.streak = opp.streak; gameState.opponent.connected = !!opp.connected; }
    }
    showScreen('game');
    hideModals();
    renderAll();
    renderGameover();
  }

  function renderGameover() {
    const msg = gameoverData;
    if (!msg) return;
    const youSlot = msg.youSlot != null ? msg.youSlot : (session ? session.youSlot : 0);
    const you = (msg.players || []).find((p) => p.slot === youSlot) || { hp: 0, level: 0 };
    const opp = (msg.players || []).find((p) => p.slot === youSlot) || null;
    const other = (msg.players || []).find((p) => p.slot !== youSlot);
    const isDraw = !!msg.draw || msg.winner == null;
    const won = !isDraw && msg.winner === youSlot;
    const badge = $('goBadge');
    badge.className = 'go-badge' + (won ? '' : (isDraw ? ' draw' : ' lose'));
    badge.textContent = won ? '胜' : (isDraw ? '和' : '负');
    $('goTitle').textContent = won ? '胜利！' : (isDraw ? '平局' : '惜败');
    let reasonText;
    if (msg.reason === 'eliminated') reasonText = won ? '对手生命归零，你赢得了对局。' : '你的生命归零，对手赢得了对局。';
    else reasonText = '双方同时倒下，本局平局。';
    const mine = (msg.players || []).find((p) => p.slot === youSlot);
    $('goSubtitle').textContent = reasonText;
    const oppName = other ? other.name : '对手';
    $('goStats').innerHTML =
      '<div class="go-stat"><small>你的剩余生命</small><b>' + (mine ? mine.hp : 0) + '</b></div>' +
      '<div class="go-stat"><small>对手剩余生命</small><b>' + (other ? other.hp : '—') + '</b></div>' +
      '<div class="go-stat"><small>对局回合</small><b>' + (msg.round || 0) + '</b></div>';
    const btn = $('rematchBtn');
    const myRematch = !!(mine && mine.rematch);
    const oppRematch = !!(other && other.rematch);
    if (myRematch) {
      btn.disabled = true;
      btn.textContent = '已确认，等待对手…';
      btn.classList.remove('primary');
    } else {
      btn.disabled = false;
      btn.textContent = oppRematch && !(session && session.practice) ? '对手已同意，再来一局' : '再来一局';
      btn.classList.add('primary');
    }
    const hint = $('goHint');
    if (session && session.practice) {
      hint.textContent = myRematch ? '正在开始新对局…' : '点击「再来一局」即可与 AI 老师重新开始。';
    } else if (myRematch) {
      hint.textContent = '已确认再来一局，等待 ' + oppName + ' 也点击「再来一局」。';
    } else if (oppRematch) {
      hint.textContent = orgNameSafe(oppName) + ' 已同意再来一局，只等你了！';
    } else {
      hint.textContent = '双方都点击「再来一局」后立即开始新对局；也可以返回首页结束本次房间。';
    }
    $('screen-gameover').classList.remove('hidden');
  }
  function orgNameSafe(name) { return name || '对手'; }

  // =========================================================
  // 动作分发
  // =========================================================
  const TUTORIAL_STEPS = [
    {
      icon: '🃏',
      title: '第一步 · 买牌',
      text: '准备阶段看屏幕下方的商店：每张长方形卡片上都写着老师的姓名、学科、班级和技能。点击卡片就能购买，金币显示在左下角。金币每回合都会发放；买的时候也可以点「锁定商店」先把这 5 张卡留到下一回合。'
    },
    {
      icon: '🔗',
      title: '第二步 · 凑羁绊',
      text: '把老师拖到棋盘上（准备阶段点老师，再点棋盘格子）。左侧「羁绊」会实时显示已经凑成的羁绊，以及还差几位就能凑成的羁绊。通常同学科、同班级的老师更容易凑在一起，上阵前先看看左侧再决定买谁。'
    },
    {
      icon: '⭐',
      title: '第三步 · 升星',
      text: '正常对战买到 3 张同名同星的老师、快速对战只需 2 张，就会自动合成 1 个更高星的老师，属性会大幅提升。升经验的按钮可以让你的等级提高、上阵人数更多。点击棋盘上的老师还能看详情、穿戴装备或出售。'
    },
    {
      icon: '🎁',
      title: '第四步 · 免费选择装备',
      text: '每 3 轮会自动弹出装备选择：3 件固定装备 + 1 件特殊装备，全部免费，选择 1 件即可。每轮选择第一次刷新免费，之后每次刷新花 2 金币；特殊装备包括「某学科全能高手」（保留自身学科，同时视为该学科老师）和「某班级勤劳代课」（保留自身班级，同时兼任该班）。关闭窗口后点击己方老师，在右侧详情面板点「穿戴」；每位老师最多穿戴 2 件装备。'
    },
    {
      icon: '🚫',
      title: '第五步 · 第 5 回合禁用',
      text: '第 5 回合开始前，血量多的一方先禁用 1 名老师，随后血量少的一方再禁用 1 名（共 2 名，血量相同则 1 号位先；每步 20 秒，超时自动随机禁用）。不能禁用双方已经上场的老师；被禁用的老师本局双方在商店刷到都无法购买。王俊成和丁峰两位 5 费校长互斥：同一玩家只能拥有其中一位，拥有后不能再购买另一位。'
    }
  ];

  function openTutorial() {
    tutorialStep = 0;
    const modal = $('tutorialModal');
    if (modal) modal.classList.remove('hidden');
    renderTutorial();
  }

  function renderTutorial() {
    const body = $('tutorialBody');
    if (!body) return;
    const step = TUTORIAL_STEPS[tutorialStep] || TUTORIAL_STEPS[0];
    const dots = TUTORIAL_STEPS.map(function (_, i) {
      return '<span class="tutorial-dot' + (i === tutorialStep ? ' on' : '') + '"></span>';
    }).join('');
    body.innerHTML =
      '<div class="tutorial-icon">' + step.icon + '</div>' +
      '<div class="tutorial-title">' + esc(step.title) + '</div>' +
      '<div class="tutorial-text">' + esc(step.text) + '</div>' +
      '<div class="tutorial-dots">' + dots + '</div>';
    const prev = $('tutorialPrevBtn');
    const next = $('tutorialNextBtn');
    const label = $('tutorialStepLabel');
    if (prev) prev.disabled = tutorialStep <= 0;
    if (next) next.textContent = tutorialStep >= TUTORIAL_STEPS.length - 1 ? '完成 ✓' : '下一步 ▸';
    if (label) label.textContent = (tutorialStep + 1) + ' / ' + TUTORIAL_STEPS.length;
  }

  function handleAction(action, el) {
    switch (action) {
      case 'openHelp':
      case 'toggleHelp':
        $('helpModal').classList.remove('hidden');
        break;
      case 'closeHelp':
        $('helpModal').classList.add('hidden');
        break;
      case 'openTutorial': openTutorial(); break;
      case 'closeTutorial': if ($('tutorialModal')) $('tutorialModal').classList.add('hidden'); break;
      case 'tutorialPrev':
        if (tutorialStep > 0) { tutorialStep--; renderTutorial(); }
        break;
      case 'tutorialNext':
        if (tutorialStep < TUTORIAL_STEPS.length - 1) { tutorialStep++; renderTutorial(); }
        else if ($('tutorialModal')) $('tutorialModal').classList.add('hidden');
        break;
      case 'sortStats': {
        const k = el && el.dataset ? el.dataset.stat : 'dmgDealt';
        if (k !== 'dmgDealt' && k !== 'dmgTaken' && k !== 'heal') break;
        if (statsSort.key === k) statsSort.dir = statsSort.dir === 'desc' ? 'asc' : 'desc';
        else statsSort = { key: k, dir: 'desc' };
        renderStats();
        break;
      }
      case 'closeHero':
        $('heroModal').classList.add('hidden');
        break;
      case 'createRoom': doCreate(); break;
      case 'practice': doPractice(); break;
      case 'joinRoom': doJoin(); break;
      case 'resumeSession': doResume(); break;
      case 'copyRoomCode': copyText(roomCodeNow(), '房间号已复制：' + roomCodeNow()); break;
      case 'copyRoomLink': copyText(roomLink(), '邀请链接已复制，发给好友即可加入'); break;
      case 'installApp': doInstall(); break;
      case 'startGame':
        if (!connected) { toast('尚未连接服务器，请稍候'); break; }
        send({ type: 'start' });
        break;
      case 'leaveRoom': leaveCurrent(false); break;
      case 'backHome': leaveCurrent(true); break;
      case 'skipBattle': skipBattleLocal(); break;
      case 'rematch': doRematch(); break;
      case 'setMode': setHomeMode(el && el.dataset ? el.dataset.mode : 'normal'); break;
      case 'banTeacher': doBanTeacher(el && el.dataset ? el.dataset.banHero : ''); break;
      case 'openEquip': doOpenEquip(); break;
      case 'closeEquip':
        if ($('equipModal')) $('equipModal').classList.add('hidden');
        equipSeenKey = equipOfferKey(roomCodeNow(), gameState && gameState.you);
        break;
      case 'toggleLockShop': doToggleLockShop(); break;
      case 'pickEquipment': doPickEquipment(el && el.dataset ? el.dataset.book : ''); break;
      case 'refreshEquipment': doRefreshEquipment(); break;
      case 'equipBook': doEquipBook(el && el.dataset ? el.dataset.book : '', el && el.dataset ? el.dataset.uid : ''); break;
      case 'unequipBook': doUnequipBook(el && el.dataset ? el.dataset.uid : '', el && el.dataset ? el.dataset.book : ''); break;
      case 'buyXp': doBuyXp(); break;
      case 'refresh': doRefresh(); break;
      case 'autoArrange': doAutoArrange(); break;
      case 'ready': doReady(); break;
      case 'sell': doSell(); break;
      case 'deselect': clearSelection(); break;
      default: break;
    }
  }

  function doBuyXp() {
    if (!canAct()) return;
    if (gameState.you.level >= E.MAX_LEVEL) { toast('已经达到最高等级'); return; }
    if (gameState.you.gold < 4) { toast('金币不足（购买经验需要 4 金币）', 'error'); return; }
    send({ type: 'buyXp' });
  }
  function doRefresh() {
    if (!canAct()) return;
    const free = gameState.you.freeRefresh || 0;
    if (free <= 0 && gameState.you.gold < 2) { toast('金币不足（刷新需要 2 金币）', 'error'); return; }
    send({ type: 'refresh' });
  }
  function doToggleLockShop() {
    if (!gameState) return;
    if (gameState.phase !== 'prep' && gameState.phase !== 'battle') { toast('现在不能锁定商店'); return; }
    send({ type: 'lockShop', locked: !gameState.you.shopLocked });
  }
  function doOpenEquip() {
    if (!gameState) return;
    if (gameState.phase === 'ban') { toast('请先完成第 5 回合的禁用阶段'); return; }
    const you = gameState.you;
    if (!you.equipSelect || you.equipSelect.picked) {
      toast('当前没有待选择的装备；每 3 轮会出现一次免费装备选择。');
      return;
    }
    $('equipModal').classList.remove('hidden');
    renderEquipment();
  }
  function doBanTeacher(heroId) {
    if (!gameState || gameState.phase !== 'ban' || !gameState.bp) return;
    if (!gameState.bp.yourTurn) { toast('还没轮到你禁用'); return; }
    if (gameState.bp.youPicked) { toast('你本轮已经禁用过一位老师了'); return; }
    if (!E.getHero(heroId)) return;
    if ((gameState.bp.candidates || []).indexOf(heroId) < 0) { toast('这位老师当前无法禁用', 'error'); return; }
    send({ type: 'banTeacher', heroId: heroId });
  }
  function doPickEquipment(bookId) {
    if (!canTradeNow()) return;
    const you = gameState.you;
    const sel = you.equipSelect;
    if (!sel || sel.picked) { toast('本轮装备已经选过了'); return; }
    if (!bookId || sel.offers.indexOf(bookId) < 0) { toast('这件装备不在本轮选择中', 'error'); return; }
    send({ type: 'pickEquipment', bookId: bookId });
  }
  function doRefreshEquipment() {
    if (!canTradeNow()) return;
    const you = gameState.you;
    const sel = you.equipSelect;
    if (!sel || sel.picked) { toast('本轮装备已经选过了'); return; }
    const cost = sel.freeRefreshUsed ? 2 : 0;
    if (you.gold < cost) { toast('金币不足（刷新装备需要 2 金币）', 'error'); return; }
    send({ type: 'refreshEquipment' });
  }
  function doEquipBook(bookId, uid) {
    if (!canTradeNow()) return;
    const you = gameState.you;
    const targetUid = uid || selectedUid;
    const u = E.findUnit(you.units, targetUid);
    if (!u) { toast('请先选中己方老师'); return; }
    if (!bookId || (you.books || []).indexOf(bookId) < 0) { toast('装备栏里没有这件未穿戴的装备', 'error'); return; }
    const maxSlots = E.MAX_BOOKS_PER_UNIT || 2;
    if (E.unitBookIds(u).length >= maxSlots) { toast('每位老师最多穿戴 ' + maxSlots + ' 件装备，先卸下一件再换', 'error'); return; }
    send({ type: 'equipBook', uid: targetUid, bookId: bookId });
  }
  function doUnequipBook(uid, bookId) {
    if (!canTradeNow()) return;
    const you = gameState.you;
    const targetUid = uid || selectedUid;
    const u = E.findUnit(you.units, targetUid);
    const books = u ? E.unitBookIds(u) : [];
    if (!u || !books.length) { toast('这位老师没有穿戴装备'); return; }
    const payload = { type: 'unequipBook', uid: targetUid };
    if (bookId && books.indexOf(bookId) >= 0) payload.bookId = bookId;
    send(payload);
  }
  function doAutoArrange() {
    if (!canAct()) return;
    selectedUid = null;
    inspectUid = null;
    send({ type: 'autoArrange' });
  }
  function doReady() {
    if (!canAct()) return;
    if (gameState.you.ready) return;
    send({ type: 'ready' });
  }
  function doSell() {
    if (!canTradeNow()) return;
    const uid = selectedUid;
    if (!uid) return;
    const u = E.findUnit(gameState.you.units, uid);
    if (!u) { clearSelection(); return; }
    selectedUid = null;
    inspectUid = null;
    send({ type: 'sell', uid: uid });
    renderBoard(); renderBench(); renderDetail(); updateSelectHint();
  }
  function doRematch() {
    if (!gameoverData) return;
    equipSeenKey = '';
    const me = (gameoverData.players || []).find((p) => p.slot === (session ? session.youSlot : gameoverData.youSlot));
    if (me) {
      if (me.rematch) return;
      me.rematch = true;
      renderGameover();
    }
    send({ type: 'rematch' });
  }

  // =========================================================
  // 事件绑定
  // =========================================================
  function onClick(e) {
    const target = e.target;
    if (!(target instanceof Element)) return;
    // 点击弹窗遮罩关闭（仅帮助/英雄弹窗）
    if (target.classList.contains('overlay') && (target.id === 'helpModal' || target.id === 'heroModal' || target.id === 'equipModal' || target.id === 'tutorialModal')) {
      target.classList.add('hidden');
      return;
    }
    const actionEl = target.closest('[data-action]');
    if (actionEl) {
      if (actionEl.disabled) return;
      e.preventDefault();
      handleAction(actionEl.dataset.action, actionEl);
      return;
    }
    const heroEl = target.closest('[data-hero]');
    if (heroEl) { openHeroModal(heroEl.dataset.hero); return; }
    const buyEl = target.closest('[data-buy]');
    if (buyEl) { onBuyClick(buyEl); return; }
    const benchEl = target.closest('.bench-slot');
    if (benchEl) { onBenchClick(benchEl); return; }
    const cellEl = target.closest('.cell');
    if (cellEl) { onCellClick(cellEl); return; }
  }

  function onKeydown(e) {
    if (e.key === 'Escape') {
      const banModal = $('banModal');
      if (banModal && !banModal.classList.contains('hidden')) return;
      hideModals();
      if (currentScreen === 'game' && selectedUid) clearSelection();
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      const target = e.target;
      if (target && target.id === 'nameInput' && e.key === 'Enter') { doCreate(); return; }
      if (target && target.id === 'joinCodeInput' && e.key === 'Enter') { doJoin(); return; }
      if (target instanceof Element) {
        const shopCard = target.closest('[data-buy]');
        if (shopCard && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onBuyClick(shopCard); return; }
      }
    }
  }

  function bindEvents() {
    document.addEventListener('click', onClick);
    document.addEventListener('keydown', onKeydown);
    window.addEventListener('resize', function () {
      if (!battle) return;
      battle.effects = [];
      measureBattle();
      drawBattleEffects(performance.now());
    });
  }

  // =========================================================
  // PWA：安装到桌面 / Service Worker
  // =========================================================
  function updateInstallUI() {
    const btn = $('installBtn');
    if (!btn) return;
    const standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
    if (standalone) { btn.classList.add('hidden'); return; }
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent || '');
    btn.classList.toggle('hidden', !(deferredInstallPrompt || ios));
    if (!deferredInstallPrompt && ios) btn.textContent = '安装说明';
  }
  function doInstall() {
    if (deferredInstallPrompt) {
      const promptEvent = deferredInstallPrompt;
      deferredInstallPrompt = null;
      promptEvent.prompt();
      if (promptEvent.userChoice && typeof promptEvent.userChoice.then === 'function') {
        promptEvent.userChoice.then((choice) => {
          if (choice && choice.outcome === 'accepted') toast('已安装到桌面');
          updateInstallUI();
        }).catch(() => {});
      }
      return;
    }
    if (/iphone|ipad|ipod/i.test(navigator.userAgent || '')) {
      toast('iPhone / iPad：点 Safari 底部分享按钮 → 添加到主屏幕', 'info');
    } else {
      toast('请点浏览器地址栏的安装图标，或稍等片刻刷新后再试', 'info');
    }
  }
  function registerPWA() {
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      updateInstallUI();
    });
    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      updateInstallUI();
      toast('已安装到桌面');
    });
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('sw.js').catch((err) => console.warn('Service Worker 注册失败', err));
      });
    }
    updateInstallUI();
  }

  // =========================================================
  // 启动
  // =========================================================
  function init() {
    registerPWA();
    session = loadSavedSession();
    fillHome();
    makeBoardCells();
    bindEvents();
    setInterval(tickClock, 100);
    setInterval(function () {
      if (connected) rawSend({ type: 'ping', t: Date.now() });
    }, 20000);
    updateConnHint();
    // 若通过邀请链接进入且没有昵称，引导用户输入昵称
    const roomParam = new URLSearchParams(location.search).get('room');
    if (roomParam) {
      const nameInput = $('nameInput');
      const codeInput = $('joinCodeInput');
      if (nameInput && !nameInput.value) nameInput.focus();
      if (codeInput) codeInput.value = String(roomParam).trim().toUpperCase().slice(0, 4);
    }
    connect();
    showScreen('home');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
