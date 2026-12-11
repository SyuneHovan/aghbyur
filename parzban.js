// --- PARZBAN ---
// Backend of the Պարզբան site (github.com/SyuneHovan/parzban): accounts, teachers,
// lessons, prepaid minutes, packages and manually confirmed payments.
// The site reaches these routes through its own /api/* rewrites.
//
// Env vars (aghbyur project):
//   PARZBAN_SECRET         signs login tokens; the same value must be set in the parzban project
//   PARZBAN_ADMIN_EMAIL    optional: this account is the admin (otherwise the first account is)
//   PARZBAN_DATABASE_URL   optional: database (otherwise the Ojakh database)
// Tables are created on first use; all start with parzban_.
const express = require('express');
const { Pool } = require('pg');
const { timingSafeEqual, createHmac, scryptSync, randomBytes } = require('crypto');

const router = express.Router();
const pool = new Pool({
  connectionString: process.env.PARZBAN_DATABASE_URL || process.env.OJAKH_DATABASE_URL,
});

// ---------- helpers ----------
const MODELS = new Set(['sonnet', 'haiku']);
const VOICE_RE = /^[A-Za-z0-9_-]{8,64}$/; // ElevenLabs voice id
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const str = (v, max, fb = '') => (v === undefined || v === null ? fb : String(v).slice(0, max));
const voice = (v, fb = '') => (VOICE_RE.test(String(v || '')) ? String(v) : fb);
const rate = (v, fb = -8) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.max(-50, Math.min(50, n)) : fb;
};
const int = (v) => {
  const n = Number.parseInt(v, 10);
  return Number.isInteger(n) ? n : null;
};
const model = (v, fb = 'sonnet') => (MODELS.has(v) ? v : fb);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const secret = () => {
  const s = process.env.PARZBAN_SECRET;
  if (!s) throw new HttpError(503, 'Պարզբանը կարգաւորուած չէ (PARZBAN_SECRET)։');
  return s;
};

function same(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

const b64 = (buf) => Buffer.from(buf).toString('base64url');

function signToken(uid) {
  const payload = b64(JSON.stringify({ uid, exp: Date.now() + 1000 * 60 * 60 * 24 * 60 }));
  return `${payload}.${b64(createHmac('sha256', secret()).update(payload).digest())}`;
}

function readToken(token) {
  const [payload, sig] = String(token || '').split('.');
  if (!payload || !sig) return null;
  const good = b64(createHmac('sha256', secret()).update(payload).digest());
  if (!same(sig, good)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return data.exp > Date.now() ? data : null;
  } catch {
    return null;
  }
}

function hashPassword(pw) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(String(pw), salt, 64).toString('hex')}`;
}

function checkPassword(pw, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const got = scryptSync(String(pw), salt, 64);
  const want = Buffer.from(hash, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

const publicUser = (u) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  is_admin: u.is_admin,
  balance_seconds: Number(u.balance_seconds),
});

// ---------- schema ----------
let schemaReady = null;
function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const q = (s) => pool.query(s);
      await q(`CREATE TABLE IF NOT EXISTS parzban_users (
        id SERIAL PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL DEFAULT '',
        pass_hash TEXT NOT NULL,
        is_admin BOOLEAN NOT NULL DEFAULT false,
        balance_seconds INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await q(`CREATE TABLE IF NOT EXISTS parzban_teachers (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        instructions TEXT NOT NULL DEFAULT '',
        voice TEXT NOT NULL DEFAULT '',
        rate INTEGER NOT NULL DEFAULT -8,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await q('ALTER TABLE parzban_teachers ADD COLUMN IF NOT EXISTS owner_id INTEGER REFERENCES parzban_users(id) ON DELETE CASCADE');
      await q('ALTER TABLE parzban_teachers ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT false');
      await q("ALTER TABLE parzban_teachers ADD COLUMN IF NOT EXISTS model TEXT NOT NULL DEFAULT 'sonnet'");
      await q(`CREATE TABLE IF NOT EXISTS parzban_lessons (
        id SERIAL PRIMARY KEY,
        teacher_id INTEGER NOT NULL REFERENCES parzban_teachers(id) ON DELETE CASCADE,
        title TEXT NOT NULL DEFAULT '',
        messages JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await q('ALTER TABLE parzban_lessons ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES parzban_users(id) ON DELETE CASCADE');
      await q(`CREATE TABLE IF NOT EXISTS parzban_packages (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        minutes INTEGER NOT NULL,
        price INTEGER NOT NULL,
        currency TEXT NOT NULL DEFAULT 'AMD',
        active BOOLEAN NOT NULL DEFAULT true,
        sort INTEGER NOT NULL DEFAULT 0
      )`);
      await q(`CREATE TABLE IF NOT EXISTS parzban_orders (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES parzban_users(id) ON DELETE CASCADE,
        package_id INTEGER REFERENCES parzban_packages(id) ON DELETE SET NULL,
        package_name TEXT NOT NULL DEFAULT '',
        minutes INTEGER NOT NULL,
        price INTEGER NOT NULL,
        currency TEXT NOT NULL DEFAULT 'AMD',
        note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        decided_at TIMESTAMPTZ
      )`);
      await q(`CREATE TABLE IF NOT EXISTS parzban_ledger (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES parzban_users(id) ON DELETE CASCADE,
        seconds INTEGER NOT NULL,
        reason TEXT NOT NULL,
        ref TEXT NOT NULL DEFAULT '',
        cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
        usage JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await q(`CREATE TABLE IF NOT EXISTS parzban_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL DEFAULT ''
      )`);
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

async function setting(key, fb = '') {
  const { rows } = await pool.query('SELECT value FROM parzban_settings WHERE key = $1', [key]);
  return rows[0] ? rows[0].value : fb;
}

// Adds (or with a negative number removes) seconds and writes it to the ledger.
async function moveSeconds(client, userId, seconds, reason, ref = '', costUsd = 0, usage = null) {
  await client.query('UPDATE parzban_users SET balance_seconds = balance_seconds + $2 WHERE id = $1', [userId, seconds]);
  await client.query(
    'INSERT INTO parzban_ledger (user_id, seconds, reason, ref, cost_usd, usage) VALUES ($1, $2, $3, $4, $5, $6)',
    [userId, seconds, reason, ref, costUsd, usage ? JSON.stringify(usage) : null]
  );
}

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ---------- middleware ----------
router.use(async (req, res, next) => {
  try {
    secret();
    await ensureSchema();
    next();
  } catch (err) {
    console.error('Parzban setup:', err.message);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Տուեալների բազան անհասանելի է։' });
  }
});

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (!err.status) console.error('Parzban error:', err);
    if (!res.headersSent) res.status(err.status || 500).json({ error: err.status ? err.message : 'Սերուերի սխալ։' });
  }
};

async function currentUser(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
  const data = m && readToken(m[1]);
  if (!data) throw new HttpError(401, 'Մուտք գործիր։');
  const { rows } = await pool.query('SELECT * FROM parzban_users WHERE id = $1', [data.uid]);
  if (!rows[0]) throw new HttpError(401, 'Մուտք գործիր։');
  return rows[0];
}

// Routes that need a signed-in user get req.user; admin routes also check is_admin.
const auth = (fn, { admin = false } = {}) => wrap(async (req, res) => {
  req.user = await currentUser(req);
  if (admin && !req.user.is_admin) throw new HttpError(403, 'Միայն ադմինի համար։');
  await fn(req, res);
});
const adminOnly = (fn) => auth(fn, { admin: true });

const internal = (fn) => wrap(async (req, res) => {
  if (!same(req.get('x-parzban-internal') || '', secret())) throw new HttpError(401, 'Not allowed.');
  await fn(req, res);
});

// ---------- accounts ----------
router.post('/auth/signup', wrap(async (req, res) => {
  const b = req.body || {};
  const email = str(b.email, 200).trim().toLowerCase();
  const name = str(b.name, 80).trim();
  const password = str(b.password, 200);
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Սխալ էլ. հասցէ։');
  if (!name) throw new HttpError(400, 'Գրիր անունդ։');
  if (password.length < 8) throw new HttpError(400, 'Գաղտնաբառը պէտք է լինի առնուազն 8 նիշ։');
  const user = await tx(async (c) => {
    const { rows: exists } = await c.query('SELECT id FROM parzban_users WHERE email = $1', [email]);
    if (exists[0]) throw new HttpError(409, 'Այս հասցէով հաշիւ արդէն կայ։');
    const adminEmail = str(process.env.PARZBAN_ADMIN_EMAIL, 200).trim().toLowerCase();
    let isAdmin;
    if (adminEmail) isAdmin = adminEmail === email;
    else {
      const { rows } = await c.query('SELECT count(*)::int AS n FROM parzban_users');
      isAdmin = rows[0].n === 0;
    }
    const { rows } = await c.query(
      'INSERT INTO parzban_users (email, name, pass_hash, is_admin) VALUES ($1, $2, $3, $4) RETURNING *',
      [email, name, hashPassword(password), isAdmin]
    );
    const trial = int(await setting('trial_minutes', '0')) || 0;
    if (trial > 0) await moveSeconds(c, rows[0].id, trial * 60, 'trial', 'Փորձնական րոպէներ');
    return (await c.query('SELECT * FROM parzban_users WHERE id = $1', [rows[0].id])).rows[0];
  });
  res.status(201).json({ token: signToken(user.id), user: publicUser(user) });
}));

router.post('/auth/login', wrap(async (req, res) => {
  const b = req.body || {};
  const email = str(b.email, 200).trim().toLowerCase();
  const { rows } = await pool.query('SELECT * FROM parzban_users WHERE email = $1', [email]);
  const user = rows[0];
  if (!user || !checkPassword(str(b.password, 200), user.pass_hash)) {
    throw new HttpError(401, 'Սխալ էլ. հասցէ կամ գաղտնաբառ։');
  }
  const adminEmail = str(process.env.PARZBAN_ADMIN_EMAIL, 200).trim().toLowerCase();
  if (adminEmail === email && !user.is_admin) {
    await pool.query('UPDATE parzban_users SET is_admin = true WHERE id = $1', [user.id]);
    user.is_admin = true;
  }
  res.json({ token: signToken(user.id), user: publicUser(user) });
}));

router.get('/me', auth(async (req, res) => {
  res.json(publicUser(req.user));
}));

// ---------- teachers ----------
async function teacherFor(user, id, { write = false } = {}) {
  const { rows } = await pool.query('SELECT * FROM parzban_teachers WHERE id = $1', [id]);
  const t = rows[0];
  const mine = t && t.owner_id === user.id;
  if (!t || (!mine && !t.is_public && !user.is_admin)) throw new HttpError(404, 'Դասախօսը չգտնուեց։');
  if (write && !mine && !user.is_admin) throw new HttpError(403, 'Այս դասախօսին կարող է փոխել միայն իր հեղինակը։');
  return t;
}

const teacherOut = (t, user) => ({ ...t, mine: t.owner_id === user.id, can_edit: t.owner_id === user.id || user.is_admin });

router.get('/teachers', auth(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT t.id, t.name, t.subject, t.voice, t.model, t.is_public, t.owner_id, t.updated_at,
            (SELECT count(*)::int FROM parzban_lessons l WHERE l.teacher_id = t.id AND l.user_id = $1) AS lessons
       FROM parzban_teachers t
      WHERE t.owner_id = $1 OR t.is_public
      ORDER BY t.is_public DESC, t.updated_at DESC`,
    [req.user.id]
  );
  res.json(rows.map((t) => teacherOut(t, req.user)));
}));

router.post('/teachers', auth(async (req, res) => {
  const b = req.body || {};
  const name = str(b.name, 80).trim();
  if (!name) throw new HttpError(400, 'Դասախօսի անունը պարտադիր է։');
  const { rows } = await pool.query(
    `INSERT INTO parzban_teachers (name, subject, instructions, voice, rate, model, owner_id, is_public)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [name, str(b.subject, 300).trim(), str(b.instructions, 8000), voice(b.voice), rate(b.rate), model(b.model),
      req.user.id, Boolean(req.user.is_admin && b.is_public)]
  );
  res.status(201).json(teacherOut(rows[0], req.user));
}));

router.get('/teachers/:id', auth(async (req, res) => {
  const t = await teacherFor(req.user, int(req.params.id));
  const out = teacherOut(t, req.user);
  if (!out.can_edit) out.instructions = ''; // other people's instructions stay private
  res.json(out);
}));

router.put('/teachers/:id', auth(async (req, res) => {
  const cur = await teacherFor(req.user, int(req.params.id), { write: true });
  const b = req.body || {};
  const name = b.name === undefined ? cur.name : str(b.name, 80).trim();
  if (!name) throw new HttpError(400, 'Դասախօսի անունը պարտադիր է։');
  const { rows } = await pool.query(
    `UPDATE parzban_teachers
        SET name = $2, subject = $3, instructions = $4, voice = $5, rate = $6, model = $7, is_public = $8, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [
      cur.id,
      name,
      b.subject === undefined ? cur.subject : str(b.subject, 300).trim(),
      b.instructions === undefined ? cur.instructions : str(b.instructions, 8000),
      b.voice === undefined ? cur.voice : voice(b.voice, cur.voice),
      b.rate === undefined ? cur.rate : rate(b.rate, cur.rate),
      b.model === undefined ? cur.model : model(b.model, cur.model),
      req.user.is_admin && b.is_public !== undefined ? Boolean(b.is_public) : cur.is_public,
    ]
  );
  res.json(teacherOut(rows[0], req.user));
}));

router.delete('/teachers/:id', auth(async (req, res) => {
  const t = await teacherFor(req.user, int(req.params.id), { write: true });
  await pool.query('DELETE FROM parzban_teachers WHERE id = $1', [t.id]);
  res.status(204).end();
}));

// ---------- lessons (each student sees only their own) ----------
async function lessonFor(user, id) {
  const { rows } = await pool.query('SELECT * FROM parzban_lessons WHERE id = $1 AND user_id = $2', [id, user.id]);
  if (!rows[0]) throw new HttpError(404, 'Դասը չգտնուեց։');
  return rows[0];
}

router.get('/lessons', auth(async (req, res) => {
  const teacher = int(req.query.teacher);
  if (teacher === null) throw new HttpError(400, 'Նշիր դասախօսին։');
  const { rows } = await pool.query(
    `SELECT id, teacher_id, title, created_at, updated_at, jsonb_array_length(messages) AS turns
       FROM parzban_lessons WHERE teacher_id = $1 AND user_id = $2 ORDER BY updated_at DESC`,
    [teacher, req.user.id]
  );
  res.json(rows);
}));

router.post('/lessons', auth(async (req, res) => {
  const b = req.body || {};
  const t = await teacherFor(req.user, int(b.teacher_id));
  const { rows } = await pool.query(
    'INSERT INTO parzban_lessons (teacher_id, user_id, title) VALUES ($1, $2, $3) RETURNING *',
    [t.id, req.user.id, str(b.title, 200).trim() || 'Նոր դաս']
  );
  res.status(201).json(rows[0]);
}));

router.get('/lessons/:id', auth(async (req, res) => {
  res.json(await lessonFor(req.user, int(req.params.id)));
}));

router.put('/lessons/:id', auth(async (req, res) => {
  const cur = await lessonFor(req.user, int(req.params.id));
  const b = req.body || {};
  let messages = cur.messages;
  if (b.messages !== undefined) {
    if (!Array.isArray(b.messages)) throw new HttpError(400, 'Սխալ հաղորդագրութիւններ։');
    messages = b.messages.slice(-400).map((m) => ({
      role: m && m.role === 'assistant' ? 'assistant' : 'user',
      content: str(m && m.content, 60000),
    }));
  }
  const title = b.title === undefined ? cur.title : str(b.title, 200).trim() || cur.title;
  const { rows } = await pool.query(
    `UPDATE parzban_lessons SET title = $2, messages = $3::jsonb, updated_at = now()
      WHERE id = $1 RETURNING id, title, updated_at`,
    [cur.id, title, JSON.stringify(messages)]
  );
  res.json(rows[0]);
}));

router.delete('/lessons/:id', auth(async (req, res) => {
  const l = await lessonFor(req.user, int(req.params.id));
  await pool.query('DELETE FROM parzban_lessons WHERE id = $1', [l.id]);
  res.status(204).end();
}));

// ---------- packages & payments (student side) ----------
router.get('/shop', auth(async (req, res) => {
  const [{ rows: packages }, { rows: orders }, instructions] = await Promise.all([
    pool.query('SELECT * FROM parzban_packages WHERE active ORDER BY sort, minutes'),
    pool.query('SELECT * FROM parzban_orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 30', [req.user.id]),
    setting('payment_instructions', ''),
  ]);
  res.json({ packages, orders, instructions, balance_seconds: Number(req.user.balance_seconds) });
}));

router.post('/orders', auth(async (req, res) => {
  const b = req.body || {};
  const { rows } = await pool.query('SELECT * FROM parzban_packages WHERE id = $1 AND active', [int(b.package_id)]);
  const p = rows[0];
  if (!p) throw new HttpError(404, 'Փաթեթը չգտնուեց։');
  const { rows: pending } = await pool.query(
    "SELECT count(*)::int AS n FROM parzban_orders WHERE user_id = $1 AND status = 'pending'", [req.user.id]
  );
  if (pending[0].n >= 5) throw new HttpError(429, 'Արդէն ունես սպասող հայտեր։ Սպասիր, մինչեւ դրանք հաստատուեն։');
  const { rows: created } = await pool.query(
    `INSERT INTO parzban_orders (user_id, package_id, package_name, minutes, price, currency, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [req.user.id, p.id, p.name, p.minutes, p.price, p.currency, str(b.note, 500).trim()]
  );
  res.status(201).json(created[0]);
}));

// ---------- admin ----------
router.get('/admin/orders', adminOnly(async (req, res) => {
  const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : 'pending';
  const { rows } = await pool.query(
    `SELECT o.*, u.name AS user_name, u.email AS user_email FROM parzban_orders o
       JOIN parzban_users u ON u.id = o.user_id
      WHERE o.status = $1 ORDER BY o.created_at ${status === 'pending' ? 'ASC' : 'DESC'} LIMIT 200`,
    [status]
  );
  res.json(rows);
}));

router.post('/admin/orders/:id/:decision', adminOnly(async (req, res) => {
  const decision = req.params.decision;
  if (!['approve', 'reject'].includes(decision)) throw new HttpError(404, 'Not found.');
  const order = await tx(async (c) => {
    const { rows } = await c.query("SELECT * FROM parzban_orders WHERE id = $1 AND status = 'pending' FOR UPDATE", [int(req.params.id)]);
    const o = rows[0];
    if (!o) throw new HttpError(404, 'Սպասող հայտը չգտնուեց։');
    const status = decision === 'approve' ? 'approved' : 'rejected';
    await c.query('UPDATE parzban_orders SET status = $2, decided_at = now() WHERE id = $1', [o.id, status]);
    if (status === 'approved') await moveSeconds(c, o.user_id, o.minutes * 60, 'order', `#${o.id} ${o.package_name}`);
    return { ...o, status };
  });
  res.json(order);
}));

router.get('/admin/users', adminOnly(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT u.id, u.name, u.email, u.is_admin, u.balance_seconds, u.created_at,
            COALESCE((SELECT -sum(seconds) FROM parzban_ledger l WHERE l.user_id = u.id AND l.reason = 'lesson'), 0)::int AS used_seconds
       FROM parzban_users u ORDER BY u.created_at DESC`
  );
  res.json(rows);
}));

router.post('/admin/users/:id/adjust', adminOnly(async (req, res) => {
  const minutes = Number(req.body && req.body.minutes);
  if (!Number.isFinite(minutes) || minutes === 0) throw new HttpError(400, 'Նշիր րոպէների քանակը։');
  const id = int(req.params.id);
  const user = await tx(async (c) => {
    const { rows } = await c.query('SELECT id FROM parzban_users WHERE id = $1', [id]);
    if (!rows[0]) throw new HttpError(404, 'Օգտատէրը չգտնուեց։');
    await moveSeconds(c, id, Math.round(minutes * 60), 'adjust', str(req.body.reason, 200) || `Ադմին՝ ${req.user.email}`);
    return (await c.query('SELECT * FROM parzban_users WHERE id = $1', [id])).rows[0];
  });
  res.json(publicUser(user));
}));

router.get('/admin/packages', adminOnly(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM parzban_packages ORDER BY sort, minutes');
  res.json(rows);
}));

function packageFields(b) {
  const name = str(b.name, 80).trim();
  const minutes = int(b.minutes);
  const price = int(b.price);
  if (!name) throw new HttpError(400, 'Փաթեթի անունը պարտադիր է։');
  if (!minutes || minutes <= 0) throw new HttpError(400, 'Սխալ րոպէներ։');
  if (price === null || price < 0) throw new HttpError(400, 'Սխալ գին։');
  const currency = (str(b.currency, 8).trim().toUpperCase() || 'AMD').replace(/[^A-Z]/g, '') || 'AMD';
  return [name, minutes, price, currency, b.active === undefined ? true : Boolean(b.active), int(b.sort) || 0];
}

router.post('/admin/packages', adminOnly(async (req, res) => {
  const { rows } = await pool.query(
    'INSERT INTO parzban_packages (name, minutes, price, currency, active, sort) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
    packageFields(req.body || {})
  );
  res.status(201).json(rows[0]);
}));

router.put('/admin/packages/:id', adminOnly(async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE parzban_packages SET name = $2, minutes = $3, price = $4, currency = $5, active = $6, sort = $7
      WHERE id = $1 RETURNING *`,
    [int(req.params.id), ...packageFields(req.body || {})]
  );
  if (!rows[0]) throw new HttpError(404, 'Փաթեթը չգտնուեց։');
  res.json(rows[0]);
}));

router.delete('/admin/packages/:id', adminOnly(async (req, res) => {
  await pool.query('DELETE FROM parzban_packages WHERE id = $1', [int(req.params.id)]);
  res.status(204).end();
}));

router.get('/admin/settings', adminOnly(async (req, res) => {
  res.json({
    payment_instructions: await setting('payment_instructions', ''),
    trial_minutes: int(await setting('trial_minutes', '0')) || 0,
  });
}));

router.put('/admin/settings', adminOnly(async (req, res) => {
  const b = req.body || {};
  const save = (k, v) => pool.query(
    'INSERT INTO parzban_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [k, v]
  );
  if (b.payment_instructions !== undefined) await save('payment_instructions', str(b.payment_instructions, 3000));
  if (b.trial_minutes !== undefined) await save('trial_minutes', String(Math.max(0, Math.min(600, int(b.trial_minutes) || 0))));
  res.json({ ok: true });
}));

router.get('/admin/usage', adminOnly(async (req, res) => {
  const period = (since) => pool.query(
    `SELECT COALESCE(-sum(seconds) FILTER (WHERE reason = 'lesson'), 0)::int AS used_seconds,
            COALESCE(sum(cost_usd), 0)::float AS cost_usd,
            COALESCE(sum(seconds) FILTER (WHERE reason = 'order'), 0)::int AS sold_seconds
       FROM parzban_ledger WHERE created_at >= $1`,
    [since]
  );
  const revenue = (since) => pool.query(
    `SELECT currency, sum(price)::bigint AS total, count(*)::int AS orders FROM parzban_orders
      WHERE status = 'approved' AND decided_at >= $1 GROUP BY currency`,
    [since]
  );
  const month = new Date();
  month.setUTCDate(1);
  month.setUTCHours(0, 0, 0, 0);
  const all = new Date(0);
  const [m, a, rm, ra] = await Promise.all([period(month), period(all), revenue(month), revenue(all)]);
  res.json({
    month: { ...m.rows[0], revenue: rm.rows },
    all: { ...a.rows[0], revenue: ra.rows },
  });
}));

// ---------- internal (called by the parzban site's own server code) ----------
router.post('/internal/teach-start', internal(async (req, res) => {
  const b = req.body || {};
  const { rows } = await pool.query('SELECT * FROM parzban_users WHERE id = $1', [int(b.user_id)]);
  const user = rows[0];
  if (!user) throw new HttpError(401, 'Մուտք գործիր։');
  const t = await teacherFor(user, int(b.teacher_id));
  res.json({
    balance_seconds: Number(user.balance_seconds),
    teacher: { id: t.id, name: t.name, subject: t.subject, instructions: t.instructions, model: t.model },
  });
}));

router.post('/internal/charge', internal(async (req, res) => {
  const b = req.body || {};
  const userId = int(b.user_id);
  const seconds = Math.max(0, Math.min(3600, int(b.seconds) || 0));
  const cost = Math.max(0, Number(b.cost_usd) || 0);
  const out = await tx(async (c) => {
    await moveSeconds(c, userId, -seconds, 'lesson', str(b.ref, 200), cost, b.usage || null);
    return (await c.query('SELECT balance_seconds FROM parzban_users WHERE id = $1', [userId])).rows[0];
  });
  res.json({ balance_seconds: out ? Number(out.balance_seconds) : 0 });
}));

module.exports = router;
module.exports._test = { signToken, readToken, hashPassword, checkPassword };
