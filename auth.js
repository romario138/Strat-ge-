/* ============================================================
   Stratège — comptes joueurs (inscription, connexion, solde de kobo)
   - Mots de passe : scrypt (jamais stockés en clair)
   - Connexion : jeton signé (HMAC-SHA256), valable 60 jours
   - Stockage : PostgreSQL si DATABASE_URL existe (conseillé, persistant),
                sinon fichier data/users.json (⚠ effacé à chaque redéploiement sur Railway)
   ============================================================ */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const NAME_RE = /^[\p{L}\p{N}_-]{3,16}$/u;
const RESERVED = ['admin', 'administrateur', 'moderateur', 'stratege', 'joueur', 'adversaire', 'support', 'system', 'systeme'];
const TOKEN_DAYS = 60;

const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? rej(e) : res(k))));
const nameKey = (s) => String(s).normalize('NFC').toLowerCase();

// ---------------- Stockage : fichier JSON ----------------
function fileStore(dir) {
  const file = path.join(dir, 'users.json');
  let db = { next: 1, users: {}, secret: null, nextBet: 1, bets: {} };
  try { db = Object.assign(db, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (e) { /* premier démarrage */ }
  const save = () => {
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file + '.tmp', JSON.stringify(db)); fs.renameSync(file + '.tmp', file); }
    catch (e) { console.error('stockage comptes:', e.message); }
  };
  return {
    kind: 'fichier (non persistant sur Railway)',
    async secret() { if (!db.secret) { db.secret = crypto.randomBytes(32).toString('hex'); save(); } return db.secret; },
    async byKey(k) { return Object.values(db.users).find((u) => u.key === k) || null; },
    async byId(id) { return db.users[id] || null; },
    async create(u, bonus) {
      if (Object.values(db.users).some((x) => x.key === u.key)) { const e = new Error('taken'); e.code = 'taken'; throw e; }
      if (u.phone && Object.values(db.users).some((x) => x.phone === u.phone)) { const e = new Error('phone_taken'); e.code = 'phone_taken'; throw e; }
      const row = Object.assign({ id: db.next++, ver: 0, createdAt: new Date().toISOString(), ledger: [] }, u);
      if (bonus) row.ledger.push({ delta: bonus, reason: 'bonus_inscription', after: u.kobo, at: row.createdAt });
      db.users[row.id] = row; save(); return row;
    },
    async touch(id) { if (db.users[id]) { db.users[id].lastLogin = new Date().toISOString(); save(); } },
    async setPhone(id, phone, op) {
      if (Object.values(db.users).some((x) => x.phone === phone)) { const e = new Error('phone_taken'); e.code = 'phone_taken'; throw e; }
      const u = db.users[id]; u.phone = phone; u.op = op; save(); return u;
    },
    // --- mises : la mise est bloquée au début de la partie, le règlement est fait une seule fois ---
    async holdBet(a, b, stake) {
      const ua = db.users[a], ub = db.users[b];
      if (!ua || !ub || String(a) === String(b)) throw fundsErr(null);
      if (ua.kobo < stake) throw fundsErr(a);
      if (ub.kobo < stake) throw fundsErr(b);
      const at = new Date().toISOString();
      [ua, ub].forEach((u) => { u.kobo -= stake; u.ledger.push({ delta: -stake, reason: 'mise', after: u.kobo, at }); });
      const id = String(db.nextBet++); db.bets[id] = { id, stake, a: String(a), b: String(b), status: 'open' }; save(); return id;
    },
    async settleBet(id, winner, fee) {
      const bt = db.bets[id]; if (!bt || bt.status !== 'open') return null;
      const at = new Date().toISOString(), pay = (uid, n, reason) => { const u = db.users[uid]; u.kobo += n; u.ledger.push({ delta: n, reason, after: u.kobo, at }); };
      if (winner == null) { pay(bt.a, bt.stake, 'remboursement'); pay(bt.b, bt.stake, 'remboursement'); bt.status = 'refunded'; }
      else { pay(winner, bt.stake * 2 - fee, 'gain'); bt.status = 'paid'; bt.winner = String(winner); bt.fee = fee; }
      save(); return { kobo: { [bt.a]: db.users[bt.a].kobo, [bt.b]: db.users[bt.b].kobo } };
    },
    async refundOpen() { let n = 0; for (const id of Object.keys(db.bets)) if (db.bets[id].status === 'open') { await this.settleBet(id, null, 0); n++; } return n; },
    async history(id, n) { const u = db.users[id]; return u ? u.ledger.slice(-n).reverse() : []; },
  };
}

function fundsErr(uid) { const e = new Error('funds'); e.code = 'funds'; e.userId = uid; return e; }

// ---------------- Stockage : PostgreSQL ----------------
async function pgStore(url) {
  const { Pool } = require('pg');
  const tryPool = async (ssl) => { const p = new Pool({ connectionString: url, ssl, max: 5 }); await p.query('SELECT 1'); return p; };
  let pool;
  try { pool = await tryPool(process.env.PGSSL === '1' ? { rejectUnauthorized: false } : false); }
  catch (e1) { try { pool = await tryPool({ rejectUnauthorized: false }); } catch (e2) { throw e1; } }
  await pool.query(`CREATE TABLE IF NOT EXISTS users(
    id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, key TEXT UNIQUE NOT NULL, pass TEXT NOT NULL,
    kobo BIGINT NOT NULL DEFAULT 0, ver INT NOT NULL DEFAULT 0, age_ok_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_login TIMESTAMPTZ)`);
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS op TEXT');
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS users_phone_uq ON users(phone) WHERE phone IS NOT NULL');
  await pool.query(`CREATE TABLE IF NOT EXISTS ledger(
    id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id), delta BIGINT NOT NULL,
    reason TEXT NOT NULL, balance_after BIGINT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await pool.query('CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL)');
  await pool.query(`CREATE TABLE IF NOT EXISTS bets(
    id BIGSERIAL PRIMARY KEY, stake BIGINT NOT NULL, a BIGINT NOT NULL, b BIGINT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
    winner BIGINT, fee BIGINT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), settled_at TIMESTAMPTZ)`);
  const row = (r) => r && { id: String(r.id), name: r.name, key: r.key, pass: r.pass, kobo: Number(r.kobo), ver: r.ver, phone: r.phone || null, op: r.op || null };
  return {
    kind: 'postgres',
    async secret() {
      const g = await pool.query("SELECT v FROM kv WHERE k='secret'"); if (g.rows[0]) return g.rows[0].v;
      const s = crypto.randomBytes(32).toString('hex');
      await pool.query("INSERT INTO kv(k,v) VALUES('secret',$1) ON CONFLICT DO NOTHING", [s]);
      return (await pool.query("SELECT v FROM kv WHERE k='secret'")).rows[0].v;
    },
    async byKey(k) { return row((await pool.query('SELECT * FROM users WHERE key=$1', [k])).rows[0]); },
    async byId(id) { return row((await pool.query('SELECT * FROM users WHERE id=$1', [id])).rows[0]); },
    async create(u, bonus) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const r = await c.query('INSERT INTO users(name,key,pass,kobo,phone,op,age_ok_at) VALUES($1,$2,$3,$4,$5,$6,now()) RETURNING *', [u.name, u.key, u.pass, u.kobo, u.phone || null, u.op || null]);
        if (bonus) await c.query("INSERT INTO ledger(user_id,delta,reason,balance_after) VALUES($1,$2,'bonus_inscription',$3)", [r.rows[0].id, bonus, u.kobo]);
        await c.query('COMMIT'); return row(r.rows[0]);
      } catch (e) { try { await c.query('ROLLBACK'); } catch (x) {} if (e.code === '23505') { const ph = /phone/.test(String(e.constraint || '') + String(e.detail || '')); const t = new Error(ph ? 'phone_taken' : 'taken'); t.code = ph ? 'phone_taken' : 'taken'; throw t; } throw e; }
      finally { c.release(); }
    },
    async touch(id) { await pool.query('UPDATE users SET last_login=now() WHERE id=$1', [id]); },
    async setPhone(id, phone, op) {
      try { return row((await pool.query('UPDATE users SET phone=$1, op=$2 WHERE id=$3 RETURNING *', [phone, op, id])).rows[0]); }
      catch (e) { if (e.code === '23505') { const t = new Error('phone_taken'); t.code = 'phone_taken'; throw t; } throw e; }
    },
    async holdBet(a, b, stake) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const r = await c.query('SELECT id,kobo FROM users WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE', [[a, b]]);
        if (String(a) === String(b) || r.rows.length !== 2) throw fundsErr(null);
        for (const u of r.rows) if (Number(u.kobo) < stake) throw fundsErr(String(u.id));
        for (const u of r.rows) {
          const nb = Number(u.kobo) - stake;
          await c.query('UPDATE users SET kobo=$1 WHERE id=$2', [nb, u.id]);
          await c.query("INSERT INTO ledger(user_id,delta,reason,balance_after) VALUES($1,$2,'mise',$3)", [u.id, -stake, nb]);
        }
        const bt = await c.query("INSERT INTO bets(stake,a,b,status) VALUES($1,$2,$3,'open') RETURNING id", [stake, a, b]);
        await c.query('COMMIT'); return String(bt.rows[0].id);
      } catch (e) { try { await c.query('ROLLBACK'); } catch (x) {} throw e; }
      finally { c.release(); }
    },
    async settleBet(id, winner, fee) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const g = await c.query("UPDATE bets SET status=$2, winner=$3, fee=$4, settled_at=now() WHERE id=$1 AND status='open' RETURNING *",
          [id, winner == null ? 'refunded' : 'paid', winner == null ? null : winner, winner == null ? null : fee]);
        if (!g.rows[0]) { await c.query('ROLLBACK'); return null; }
        const bt = g.rows[0], stake = Number(bt.stake), kobo = {};
        const pay = async (uid, n, reason) => {
          const u = await c.query('UPDATE users SET kobo=kobo+$1 WHERE id=$2 RETURNING kobo', [n, uid]);
          await c.query('INSERT INTO ledger(user_id,delta,reason,balance_after) VALUES($1,$2,$3,$4)', [uid, n, reason, u.rows[0].kobo]);
          kobo[String(uid)] = Number(u.rows[0].kobo);
        };
        if (winner == null) { await pay(bt.a, stake, 'remboursement'); await pay(bt.b, stake, 'remboursement'); }
        else await pay(winner, stake * 2 - fee, 'gain');
        for (const uid of [String(bt.a), String(bt.b)]) if (kobo[uid] == null) kobo[uid] = Number((await c.query('SELECT kobo FROM users WHERE id=$1', [uid])).rows[0].kobo);
        await c.query('COMMIT'); return { kobo };
      } catch (e) { try { await c.query('ROLLBACK'); } catch (x) {} throw e; }
      finally { c.release(); }
    },
    async refundOpen() { const r = await pool.query("SELECT id FROM bets WHERE status='open'"); for (const x of r.rows) await this.settleBet(String(x.id), null, 0); return r.rows.length; },
    async history(id, n) { return (await pool.query('SELECT delta,reason,balance_after AS after,created_at AS at FROM ledger WHERE user_id=$1 ORDER BY id DESC LIMIT $2', [id, n])).rows.map((x) => ({ delta: Number(x.delta), reason: x.reason, after: Number(x.after), at: x.at })); },
  };
}

async function openStore(dir) {
  if (process.env.DATABASE_URL) {
    try { const s = await pgStore(process.env.DATABASE_URL); console.log('Comptes : base PostgreSQL connectée.'); return s; }
    catch (e) { console.error('⚠️  PostgreSQL indisponible (' + e.message + ') : repli sur un fichier NON persistant.'); }
  } else console.warn('⚠️  DATABASE_URL absent : les comptes sont gardés dans un fichier, effacé à chaque redéploiement. Ajoute une base PostgreSQL sur Railway.');
  return fileStore(dir);
}

// ---------------- Logique de compte ----------------
async function makeAuth(opts) {
  opts = opts || {};
  const store = opts.store || await openStore(opts.dir);
  const secret = await store.secret();
  const startKobo = Number.isInteger(opts.startKobo) ? opts.startKobo : 100;
  const fails = new Map(), regs = new Map();

  const sign = (body) => crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const issue = (u) => { const b = Buffer.from(JSON.stringify({ u: u.id, v: u.ver, e: Date.now() + TOKEN_DAYS * 864e5 })).toString('base64url'); return b + '.' + sign(b); };
  const pub = (u) => ({ name: u.name, kobo: u.kobo, op: u.op || null, phone: u.phone ? u.phone[0] + '••••••' + u.phone.slice(-2) : null });
  const fail = (code, msg) => { const e = new Error(msg); e.code = code; return e; };

  function throttle(map, k, max, ms) { const now = Date.now(), r = map.get(k); if (r && r.until > now && r.n >= max) throw fail('rate', 'Trop de tentatives, réessaie dans quelques minutes.'); }
  function hit(map, k, ms) { const now = Date.now(), r = map.get(k); if (!r || r.until <= now) map.set(k, { n: 1, until: now + ms }); else r.n++; }

  function checkName(name) {
    name = typeof name === 'string' ? name.normalize('NFC').trim() : '';
    if (!NAME_RE.test(name)) throw fail('bad_name', 'Pseudo : 3 à 16 caractères (lettres, chiffres, _ ou -).');
    if (RESERVED.includes(nameKey(name))) throw fail('bad_name', 'Ce pseudo est réservé.');
    return name;
  }
  // Numéro Mobile Money camerounais : 9 chiffres commençant par 6 (le +237 est accepté), MTN ou Orange
  function checkPhone(raw) {
    const s = String(raw == null ? '' : raw).replace(/[\s.\-()]/g, '').replace(/^(\+|00)?237/, '');
    if (!/^6\d{8}$/.test(s)) throw fail('bad_phone', 'Numéro invalide : 9 chiffres commençant par 6 (ex. 6XXXXXXXX).');
    const op = /^(67|65[0-4]|68)/.test(s) ? 'mtn' : /^(69|65[5-9]|64)/.test(s) ? 'orange' : null;
    if (!op) throw fail('bad_phone', 'Seuls les numéros MTN et Orange sont acceptés.');
    return { phone: s, op };
  }
  function checkPass(pw) {
    if (typeof pw !== 'string' || pw.length < 8 || pw.length > 64) throw fail('bad_pass', 'Mot de passe : 8 à 64 caractères.');
    return pw;
  }

  return {
    store,
    async register(name, password, age18, ip, phoneRaw) {
      if (age18 !== true) throw fail('age', 'Tu dois confirmer avoir 18 ans ou plus.');
      name = checkName(name); checkPass(password); const ph = checkPhone(phoneRaw);
      throttle(regs, ip || '?', 5, 36e5); hit(regs, ip || '?', 36e5);
      const salt = crypto.randomBytes(16).toString('base64url');
      const pass = 'scrypt$' + salt + '$' + (await scrypt(password, salt)).toString('base64url');
      try {
        const u = await store.create({ name, key: nameKey(name), pass, kobo: startKobo, phone: ph.phone, op: ph.op }, startKobo);
        return { user: u, auth: issue(u) };
      } catch (e) { if (e.code === 'taken') throw fail('taken', 'Ce pseudo est déjà pris.'); if (e.code === 'phone_taken') throw fail('phone_taken', 'Ce numéro est déjà utilisé par un autre compte.'); throw e; }
    },
    async setPhone(user, phoneRaw) {
      const u = await store.byId(user.id); if (!u) throw fail('no_user', 'Compte introuvable.');
      if (u.phone) throw fail('phone_set', 'Ton numéro est déjà enregistré.');
      const ph = checkPhone(phoneRaw);
      try { return await store.setPhone(u.id, ph.phone, ph.op); } catch (e) { if (e.code === 'phone_taken') throw fail('phone_taken', 'Ce numéro est déjà utilisé par un autre compte.'); throw e; }
    },
    async login(name, password, ip) {
      const k = nameKey(typeof name === 'string' ? name.trim() : ''), kk = 'u:' + k, ki = 'i:' + (ip || '?');
      throttle(fails, kk, 5, 6e5); throttle(fails, ki, 20, 6e5);
      const u = typeof password === 'string' && password.length <= 200 ? await store.byKey(k) : null;
      let ok = false;
      if (u) { const [, salt, hash] = u.pass.split('$'); const a = await scrypt(password, salt), b = Buffer.from(hash, 'base64url'); ok = a.length === b.length && crypto.timingSafeEqual(a, b); }
      else await scrypt('x', 'x'); // temps constant : on ne révèle pas si le pseudo existe
      if (!ok) { hit(fails, kk, 6e5); hit(fails, ki, 6e5); throw fail('bad_login', 'Pseudo ou mot de passe incorrect.'); }
      fails.delete(kk); await store.touch(u.id); return { user: u, auth: issue(u) };
    },
    async verify(token) {
      if (typeof token !== 'string' || token.length > 400) return null;
      const [b, sg] = token.split('.'); if (!b || !sg) return null;
      const good = sign(b); if (sg.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sg), Buffer.from(good))) return null;
      let p; try { p = JSON.parse(Buffer.from(b, 'base64url').toString()); } catch (e) { return null; }
      if (!p || p.e < Date.now()) return null;
      const u = await store.byId(p.u); return u && u.ver === p.v ? u : null;
    },
    fresh: (u) => store.byId(u.id), pub,
  };
}
module.exports = { makeAuth, fileStore, NAME_RE };
