/* ============================================================
   Stratège — serveur de partie en ligne (mode gratuit)
   Aucune dépendance : Node.js 18+ suffit (http + crypto + moteur engine.js).
   Lancer :  node server.js         (port 8080, ou PORT=3000 node server.js)
   Santé  :  GET /health
   Protocole : voir PROTOCOLE.md
   ============================================================ */
'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const D = require('./engine.js');
const { makeAuth } = require('./auth.js');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 64 * 1024;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// ------------------------------------------------------------
// WebSocket minimal (RFC 6455) : texte, ping/pong, fermeture, fragmentation
// ------------------------------------------------------------
class Conn extends EventEmitter {
  constructor(socket) {
    super(); this.socket = socket; this.buf = Buffer.alloc(0); this.frag = null; this.alive = true; this.closed = false;
    socket.setNoDelay(true);
    socket.on('data', (d) => { if (this.closed) return; this.buf = Buffer.concat([this.buf, d]); try { this.parse(); } catch (e) { this.fail(1002); } });
    socket.on('close', () => this.finish());
    socket.on('error', () => this.finish());
  }
  finish() { if (this.dead) return; this.dead = true; this.closed = true; this.emit('close'); }
  fail(code) { this.close(code); }
  parse() {
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const fin = !!(b[0] & 128), op = b[0] & 15, masked = !!(b[1] & 128); let len = b[1] & 127, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; if (b.readUInt32BE(2)) return this.fail(1009); len = b.readUInt32BE(6); off = 10; }
      if (len > MAX_FRAME) return this.fail(1009);
      if (!masked) return this.fail(1002);
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4), payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      if (op === 8) return this.close(1000);
      if (op === 9) { this.raw(0xA, payload); continue; }
      if (op === 10) { this.alive = true; continue; }
      if (op === 2) return this.close(1003);
      if (op === 1) this.frag = [payload]; else if (op === 0 && this.frag) { this.frag.push(payload); } else return this.fail(1002);
      if (this.frag.reduce((n, x) => n + x.length, 0) > MAX_FRAME) return this.fail(1009);
      if (fin) { const msg = Buffer.concat(this.frag).toString('utf8'); this.frag = null; this.emit('message', msg); }
    }
  }
  raw(op, payload) {
    if (this.closed || this.socket.destroyed) return;
    const n = payload.length; let h;
    if (n < 126) h = Buffer.from([0x80 | op, n]);
    else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(n, 2); }
    else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeUInt32BE(n, 6); }
    this.socket.write(Buffer.concat([h, payload]));
  }
  send(obj) {
    if (this.closed) return;
    if (this.socket.writableLength > 1 << 20) return this.close(1013);
    this.raw(1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }
  ping() { this.raw(9, Buffer.alloc(0)); }
  close(code) {
    if (this.closed) return; const p = Buffer.alloc(2); p.writeUInt16BE(code || 1000, 0);
    try { this.raw(8, p); } catch (e) {}
    this.closed = true; try { this.socket.end(); } catch (e) {} setTimeout(() => { try { this.socket.destroy(); } catch (e) {} }, 500).unref();
    this.finish();
  }
}

// ------------------------------------------------------------
// Serveur
// ------------------------------------------------------------
async function start(cfg) {
  cfg = Object.assign({
    port: +process.env.PORT || 8080,
    turnMs: +process.env.TURN_MS || 30000,        // durée d'un tour
    firstMs: +process.env.FIRST_MS || 35000,      // 1er coup de celui qui commence
    matchMs: +process.env.MATCH_MS || 240000,     // durée max d'une partie
    graceMs: +process.env.GRACE_MS || 60000,      // absence max avant forfait
    roomWaitMs: +process.env.ROOM_WAIT_MS || 600000,
    rateBurst: +process.env.RATE_BURST || 30,     // messages en rafale autorisés par connexion
    rateRate: +process.env.RATE_PER_S || 10,      // puis messages par seconde
    origins: (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean), // vide = tout accepter (dev)
    startKobo: process.env.START_KOBO === undefined ? 100 : Math.max(0, parseInt(process.env.START_KOBO, 10) || 0), // kobo offerts à l'inscription
    logFile: process.env.GAME_LOG === undefined ? path.join(__dirname, 'data', 'games.jsonl') : process.env.GAME_LOG, // '' = pas de journal
  }, cfg || {});

  const auth = await makeAuth({ dir: path.join(__dirname, 'data'), startKobo: cfg.startKobo, store: cfg.authStore });
  const TIERS = { 50: .06, 100: .05, 250: .05, 500: .08, 1000: .08 }; // mise → frais (part de la cagnotte)
  const busyUsers = new Set();  // comptes ayant une mise en attente ou en cours (une seule à la fois)
  let betQ = [];                // sessions en attente d'une partie avec mises
  try { const n = await auth.store.refundOpen(); if (n) console.log('Mises interrompues remboursées :', n); } catch (e) { console.error('remboursement au démarrage:', e.message); }
  const sessions = new Map();   // token → session
  const rooms = new Map();      // code → room
  let queue = [];               // sessions en attente de partie rapide
  const startedAt = Date.now();

  const rnd = (n) => crypto.randomInt(0, n);
  const newToken = () => crypto.randomBytes(18).toString('base64url');
  const newCode = () => { for (;;) { let c = ''; for (let i = 0; i < 5; i++) c += CODE_CHARS[rnd(CODE_CHARS.length)]; if (!rooms.has(c)) return c; } };
  const cleanName = (s) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 20) : '') || 'Joueur';
  const out = (s, o) => { if (s.ws) s.ws.send(o); };
  const err = (s, code, msg) => out(s, { t: 'error', code, msg });

  // ----- Horloge de partie -----
  function actorOf(G) { return G.pending ? G.pending.who : G.turn; }
  function limitFor(room, actor) { const G = room.G; return (actor === G.first && G.tn === 0 && !G.pending) ? cfg.firstMs : cfg.turnMs; }
  function setClock(room, force) {
    const G = room.G, a = actorOf(G), key = a + ':' + G.tn;
    if (force || room.clockKey !== key) { room.clockKey = key; room.deadline = Date.now() + limitFor(room, a); }
    arm(room);
  }
  function arm(room) {
    clearTimeout(room.timer); if (room.G.over) return;
    const next = Math.min(room.deadline, room.matchDeadline), wait = Math.max(0, next - Date.now());
    room.timer = setTimeout(() => tick(room), wait + 5);
  }
  function tick(room) {
    const G = room.G; if (G.over) return; const now = Date.now();
    if (now >= room.matchDeadline) D.matchTimeout(G);
    else if (now >= room.deadline) { const a = actorOf(G); D.timeout(G, a); room.clockKey = null; }
    afterChange(room, true);
  }
  function clockInfo(room) {
    const G = room.G, now = Date.now();
    return { actor: actorOf(G), remaining: Math.max(0, room.deadline - now), matchRemaining: Math.max(0, room.matchDeadline - now), turnLimit: limitFor(room, actorOf(G)) };
  }

  // ----- Diffusion de l'état -----
  function pushState(room, seat, type, since) {
    const s = room.players[seat], G = room.G; if (!s || !s.ws) return;
    const v = D.view(G, seat, since == null ? s.sentEv : since);
    out(s, { t: type, view: v, legal: G.over ? [] : D.legalActions(G, seat), clock: G.over ? null : clockInfo(room) });
    s.sentEv = G.events.length;
  }
  function broadcast(room) { pushState(room, 0, 'update'); pushState(room, 1, 'update'); }
  function afterChange(room, forceClock) {
    const G = room.G;
    if (G.over) { endGame(room); return; }
    setClock(room, forceClock); broadcast(room);
  }
  function endGame(room) {
    if (room.ended) return; room.ended = true; clearTimeout(room.timer);
    broadcast(room);
    const G = room.G;
    if (cfg.logFile) {
      try {
        fs.mkdirSync(path.dirname(cfg.logFile), { recursive: true });
        fs.appendFileSync(cfg.logFile, JSON.stringify({ ts: new Date().toISOString(), room: room.code, seed: G.seed, first: G.first, winner: G.winner,
          names: room.players.map((p) => p.name), actions: G.actions }) + '\n');
      } catch (e) { console.error('journal:', e.message); }
    }
    room.players.forEach((p) => { if (p) clearTimeout(p.grace); });
    if (room.bet) settleBetRoom(room);
    room.cleanup = setTimeout(() => dropRoom(room), 120000); room.cleanup.unref && room.cleanup.unref();
  }
  function dropRoom(room) {
    clearTimeout(room.timer); clearTimeout(room.cleanup); clearTimeout(room.wait); rooms.delete(room.code);
    room.players.forEach((p) => { if (p && p.room === room) { p.room = null; p.seat = null; } });
  }

  // ----- Création de parties -----
  function startGame(room) {
    room.G = D.createGame({ seed: rnd(4294967296) });
    room.matchDeadline = Date.now() + cfg.matchMs; room.clockKey = null; room.ended = false;
    clearTimeout(room.wait);
    room.players.forEach((s, i) => { s.room = room; s.seat = i; s.sentEv = 0; });
    room.players.forEach((s, i) => { out(s, { t: 'start', you: i, opp: room.players[i ^ 1].name, code: room.code }); });
    setClock(room, true); broadcast(room);
  }
  function leaveBetQ(s) { if (betQ.includes(s)) { betQ = betQ.filter((x) => x !== s); if (s.user) busyUsers.delete(String(s.user.id)); } }
  async function settleBetRoom(room) {
    const b = room.bet; if (b.done) return; b.done = true;
    const w = room.G.winner === 0 || room.G.winner === 1 ? room.G.winner : null;
    try {
      const r = await auth.store.settleBet(b.id, w == null ? null : b.ids[w], b.fee);
      room.players.forEach((p, i) => {
        if (!p) return; const kobo = r && r.kobo[b.ids[i]]; if (kobo != null && p.user) p.user.kobo = kobo;
        const delta = w == null ? 0 : (w === i ? 2 * b.stake - b.fee - b.stake : -b.stake);
        out(p, { t: 'wallet', kobo, delta, reason: w == null ? 'nul' : (w === i ? 'gain' : 'perte'), stake: b.stake });
      });
    } catch (e) { console.error('règlement de la mise (sera remboursée au prochain démarrage) :', e); }
    finally { b.ids.forEach((id) => busyUsers.delete(id)); }
  }
  async function startBet(s, opp, stake) {
    let id;
    try { id = await auth.store.holdBet(String(s.user.id), String(opp.user.id), stake); }
    catch (e) {
      [s, opp].forEach((p) => {
        const bad = e.code === 'funds' && (e.userId == null || String(e.userId) === String(p.user.id));
        if (bad) { busyUsers.delete(String(p.user.id)); err(p, e.code === 'funds' ? 'funds' : 'server', 'Solde insuffisant : il te faut ' + stake + ' kobo.'); }
        else if (e.code === 'funds' && p.ws) { p.stake = stake; betQ.push(p); out(p, { t: 'queued', bet: stake }); }
        else { busyUsers.delete(String(p.user.id)); err(p, 'server', 'Erreur serveur, aucune mise prélevée.'); }
      });
      if (e.code !== 'funds') console.error('mise:', e);
      return;
    }
    const players = rnd(2) ? [s, opp] : [opp, s];
    const room = { code: newCode(), players, G: null, bet: { id, stake, fee: Math.round(2 * stake * TIERS[stake]), ids: players.map((p) => String(p.user.id)) } };
    rooms.set(room.code, room); startGame(room);
  }
  function betQuick(s, stake) {
    if (!s.user) return err(s, 'login', 'Connecte-toi à ton compte pour jouer avec des mises.');
    stake = +stake; if (!TIERS[stake]) return err(s, 'bad_stake', 'Mise invalide.');
    if (!detach(s)) return err(s, 'in_game', 'Une partie est déjà en cours');
    const uid = String(s.user.id); if (busyUsers.has(uid)) return err(s, 'busy', 'Tu as déjà une mise en cours.');
    busyUsers.add(uid);
    auth.fresh(s.user).then((u) => {
      if (!u || u.kobo < stake) { busyUsers.delete(uid); return err(s, 'funds', 'Solde insuffisant : il te faut ' + stake + ' kobo.'); }
      s.user = u;
      const opp = betQ.find((x) => x !== s && x.ws && x.stake === stake);
      if (opp) { betQ = betQ.filter((x) => x !== opp); startBet(s, opp, stake); }
      else { s.stake = stake; betQ.push(s); out(s, { t: 'queued', bet: stake }); }
    }).catch((e) => { busyUsers.delete(uid); console.error('betQuick:', e); err(s, 'server', 'Erreur serveur'); });
  }
  function detach(s) { // quitter l'état précédent avant une nouvelle recherche
    queue = queue.filter((x) => x !== s); leaveBetQ(s);
    const r = s.room; if (!r) return true;
    if (r.G && !r.G.over) return false;
    if (!r.G) { dropRoom(r); return true; }
    s.room = null; s.seat = null; return true;
  }
  function quick(s) {
    if (!detach(s)) return err(s, 'in_game', 'Une partie est déjà en cours');
    const opp = queue.find((x) => x !== s && x.ws);
    if (opp) {
      queue = queue.filter((x) => x !== opp);
      const room = { code: newCode(), players: rnd(2) ? [s, opp] : [opp, s], G: null }; rooms.set(room.code, room); startGame(room);
    } else { queue.push(s); out(s, { t: 'queued' }); }
  }
  function create(s) {
    if (!detach(s)) return err(s, 'in_game', 'Une partie est déjà en cours');
    const room = { code: newCode(), players: [s, null], G: null }; rooms.set(room.code, room);
    s.room = room; s.seat = 0; out(s, { t: 'room', code: room.code });
    room.wait = setTimeout(() => { if (!room.G) { out(s, { t: 'room_expired' }); dropRoom(room); } }, cfg.roomWaitMs); room.wait.unref && room.wait.unref();
  }
  function join(s, code) {
    code = typeof code === 'string' ? code.trim().toUpperCase() : '';
    const room = rooms.get(code);
    if (!room || room.G) return err(s, 'no_room', 'Salon introuvable ou déjà complet');
    if (room.players[0] === s) return err(s, 'own_room', 'C’est ton propre salon');
    if (!detach(s)) return err(s, 'in_game', 'Une partie est déjà en cours');
    room.players[1] = s; if (!room.players[0].ws) { dropRoom(room); return err(s, 'no_room', 'Le créateur est parti'); }
    if (Math.random() < .5) room.players.reverse(); startGame(room);
  }
  function cancel(s) {
    queue = queue.filter((x) => x !== s); leaveBetQ(s);
    const r = s.room; if (r && !r.G && r.players[0] === s) dropRoom(r);
    out(s, { t: 'cancelled' });
  }

  // ----- Coups -----
  const ACTIONS = { play: ['i'], activate: ['i'], bank: [], choose: ['k'], resign: [] };
  function act(s, a) {
    const room = s.room; if (!room || !room.G) return err(s, 'no_game', 'Pas de partie en cours');
    if (room.G.over) return err(s, 'over', 'Partie terminée');
    if (!a || typeof a !== 'object' || !ACTIONS[a.t]) return err(s, 'bad_action', 'Action inconnue');
    const clean = { t: a.t };
    for (const f of ACTIONS[a.t]) { if (!Number.isInteger(a[f])) return err(s, 'bad_action', 'Champ « ' + f + ' » invalide'); clean[f] = a[f]; }
    const r = D.apply(room.G, s.seat, clean);
    if (!r.ok) return err(s, 'illegal', r.error);
    afterChange(room);
  }

  // ----- Connexions / sessions -----
  function attach(conn, token, name, user) {
    let s = token && sessions.get(token);
    if (s) {
      if (s.ws && s.ws !== conn) { s.ws.removeAllListeners('close'); s.ws.close(4000); }
      s.ws = conn; clearTimeout(s.grace); clearTimeout(s.purge);
    } else { s = { token: newToken(), name: 'Joueur', ws: conn, room: null, seat: null, sentEv: 0, user: null }; sessions.set(s.token, s); }
    if (user) s.user = user;
    if (s.user) s.name = s.user.name; else if (name != null) s.name = cleanName(name);
    conn.session = s;
    out(s, { t: 'welcome', token: s.token, name: s.name, user: s.user ? auth.pub(s.user) : null });
    const r = s.room;
    if (r && r.G) {
      pushState(r, s.seat, 'sync', Math.max(0, r.G.events.length - 40));
      const o = r.players[s.seat ^ 1]; if (o) out(o, { t: 'opp', connected: true });
      if (o && !o.ws) out(s, { t: 'opp', connected: false });
    } else if (r && !r.G) out(s, { t: 'room', code: r.code });
    return s;
  }
  function lost(conn) {
    const s = conn.session; if (!s || s.ws !== conn) return;
    s.ws = null; queue = queue.filter((x) => x !== s); leaveBetQ(s);
    const r = s.room;
    if (r && r.G && !r.G.over) {
      const o = r.players[s.seat ^ 1]; if (o) out(o, { t: 'opp', connected: false, graceMs: cfg.graceMs });
      s.grace = setTimeout(() => { if (!s.ws && r.G && !r.G.over) { D.apply(r.G, s.seat, { t: 'resign' }); afterChange(r); } }, cfg.graceMs);
      s.grace.unref && s.grace.unref();
    } else if (r && !r.G) dropRoom(r);
    s.purge = setTimeout(() => { if (!s.ws && (!s.room || s.room.ended)) sessions.delete(s.token); }, 10 * 60 * 1000); s.purge.unref && s.purge.unref();
  }

  // ----- Comptes -----
  async function doAuth(s, conn, m) {
    try {
      if (m.t !== 'me' && s.room && s.room.G && !s.room.G.over) return err(s, 'in_game', 'Termine ta partie avant de changer de compte');
      if (m.t === 'logout') { s.user = null; s.name = 'Joueur'; return out(s, { t: 'logged_out' }); }
      let r;
      if (m.t === 'set_phone') {
        if (!s.user) return out(s, { t: 'auth_error', code: 'no_user', msg: 'Non connecté' });
        s.user = await auth.setPhone(s.user, m.phone); return out(s, { t: 'me', user: auth.pub(s.user) });
      }
      if (m.t === 'register') r = await auth.register(m.name, m.password, m.age18 === true, conn.ip, m.phone);
      else if (m.t === 'login') r = await auth.login(m.name, m.password, conn.ip);
      else if (m.t === 'auth') {
        const u = await auth.verify(m.auth);
        if (!u) return out(s, { t: 'auth_error', code: 'expired', msg: 'Session expirée, reconnecte-toi.' });
        r = { user: u, auth: m.auth };
      } else {
        if (!s.user) return out(s, { t: 'auth_error', code: 'no_user', msg: 'Non connecté' });
        s.user = (await auth.fresh(s.user)) || s.user; return out(s, { t: 'me', user: auth.pub(s.user) });
      }
      s.user = r.user; s.name = r.user.name;
      out(s, { t: 'auth_ok', auth: r.auth, user: auth.pub(r.user), created: m.t === 'register' });
    } catch (e) {
      out(s, { t: 'auth_error', code: e.code || 'server', msg: e.code ? e.message : 'Erreur serveur' });
      if (!e.code) console.error('auth:', e);
    }
  }

  function onMessage(conn, raw) {
    // limiteur de débit (jetons) : rafale cfg.rateBurst, recharge cfg.rateRate par seconde
    const now = Date.now(); conn.tok = Math.min(cfg.rateBurst, (conn.tok == null ? cfg.rateBurst : conn.tok) + (now - (conn.tt || now)) * cfg.rateRate / 1000); conn.tt = now;
    if (conn.tok < 1) { if (++conn.over > 50) conn.close(1008); return conn.session ? err(conn.session, 'rate', 'Trop de messages') : undefined; }
    conn.tok -= 1;
    let m; try { m = JSON.parse(raw); } catch (e) { return conn.send({ t: 'error', code: 'bad_json', msg: 'JSON invalide' }); }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') return conn.send({ t: 'error', code: 'bad_msg', msg: 'Message invalide' });
    if (m.t === 'ping') return conn.send({ t: 'pong', now: Date.now() });
    if (m.t === 'hello') {
      if (conn.session || conn.helloing) return; conn.helloing = true;
      return void (async () => { let u = null; try { u = await auth.verify(m.auth); } catch (e) {} attach(conn, typeof m.token === 'string' ? m.token : null, m.name, u); })();
    }
    const s = conn.session; if (!s) return conn.send({ t: 'error', code: 'no_hello', msg: 'Envoie d’abord « hello »' });
    switch (m.t) {
      case 'name': if (!s.user) s.name = cleanName(m.name); break;
      case 'register': case 'login': case 'auth': case 'logout': case 'me': case 'set_phone': doAuth(s, conn, m); break;
      case 'quick': quick(s); break;
      case 'bet_quick': betQuick(s, m.stake); break;
      case 'wallet': if (!s.user) err(s, 'login', 'Connecte-toi à ton compte.'); else auth.fresh(s.user).then(async (u) => { if (u) s.user = u; out(s, { t: 'wallet', kobo: s.user.kobo, hist: await auth.store.history(s.user.id, 20) }); }).catch(() => err(s, 'server', 'Erreur serveur')); break;
      case 'create': create(s); break;
      case 'join': join(s, m.code); break;
      case 'cancel': cancel(s); break;
      case 'act': act(s, m.a); break;
      case 'sync': if (s.room && s.room.G) pushState(s.room, s.seat, 'sync', Math.max(0, s.room.G.events.length - 40)); else err(s, 'no_game', 'Pas de partie en cours'); break;
      case 'leave': if (s.room && s.room.G && !s.room.G.over) act(s, { t: 'resign' }); else cancel(s); break;
      default: err(s, 'bad_msg', 'Message inconnu');
    }
  }

  // ----- HTTP + upgrade -----
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, rooms: rooms.size, waiting: queue.length, sessions: sessions.size, comptes: auth.store.kind, uptime: Math.round((Date.now() - startedAt) / 1000) }));
    }
    res.writeHead(404); res.end('Not found');
  });
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'], origin = req.headers.origin;
    if (req.url.split('?')[0] !== '/ws' || String(req.headers.upgrade).toLowerCase() !== 'websocket' || !key) { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    if (cfg.origins.length && !cfg.origins.includes(origin)) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const acc = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
    const conn = new Conn(socket); conn.over = 0;
    conn.ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || socket.remoteAddress || '?';
    conn.on('message', (m) => { try { onMessage(conn, m); } catch (e) { console.error('erreur message:', e); conn.send({ t: 'error', code: 'server', msg: 'Erreur serveur' }); } });
    conn.on('close', () => lost(conn));
    // le client a 10 s pour dire « hello »
    setTimeout(() => { if (!conn.session) conn.close(4001); }, 10000).unref();
  });
  const hb = setInterval(() => {
    sessions.forEach((s) => { const c = s.ws; if (!c) return; if (!c.alive) return c.close(1001); c.alive = false; c.ping(); });
  }, 20000); hb.unref();

  return new Promise((resolve) => server.listen(cfg.port, () => {
    const port = server.address().port;
    resolve({ port, cfg, rooms, sessions, close: () => { clearInterval(hb); rooms.forEach((r) => { clearTimeout(r.timer); clearTimeout(r.cleanup); clearTimeout(r.wait); });
      sessions.forEach((s) => { clearTimeout(s.grace); clearTimeout(s.purge); if (s.ws) s.ws.close(1001); }); server.close(); } });
  }));
}

if (require.main === module) {
  start().then((s) => console.log('Serveur Stratège prêt : ws://localhost:' + s.port + '/ws   (santé : http://localhost:' + s.port + '/health)'
    + (s.cfg.origins.length ? '' : '\n⚠️  ALLOWED_ORIGINS non défini : toutes les origines sont acceptées (OK en test, à restreindre en ligne).')));
}
module.exports = { start };
