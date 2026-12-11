// --- PARZBAN ---
// Teachers and lessons for the Պարզբան site (github.com/SyuneHovan/parzban).
// The site reaches these routes through its own /api/* rewrites.
// Every route needs the "x-parzban-key" header = PARZBAN_KEY env var.
// Database: PARZBAN_DATABASE_URL, or the Ojakh database if that is not set.
// Tables are created on first use: parzban_teachers, parzban_lessons.
const express = require('express');
const { Pool } = require('pg');
const { timingSafeEqual, createHash } = require('crypto');

const router = express.Router();
const pool = new Pool({
  connectionString: process.env.PARZBAN_DATABASE_URL || process.env.OJAKH_DATABASE_URL,
});

const VOICE_RE = /^[a-z]{2,3}-[A-Z]{2}-[A-Za-z]+Neural$/;
const str = (v, max, fb = '') => (v === undefined || v === null ? fb : String(v).slice(0, max));
const voice = (v, fb = 'hy-AM-AnahitNeural') => (VOICE_RE.test(String(v || '')) ? String(v) : fb);
const rate = (v, fb = -8) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.max(-50, Math.min(50, n)) : fb;
};
const fail = (res, status, error) => res.status(status).json({ error });

function keysMatch(given, expected) {
  const a = createHash('sha256').update(String(given)).digest();
  const b = createHash('sha256').update(String(expected)).digest();
  return timingSafeEqual(a, b);
}

router.use((req, res, next) => {
  const expected = process.env.PARZBAN_KEY;
  if (!expected) return fail(res, 503, 'Մուտքի բանալին կարգաւորուած չէ (PARZBAN_KEY)։');
  const given = req.get('x-parzban-key');
  if (!given || !keysMatch(given, expected)) return fail(res, 401, 'Սխալ մուտքի բանալի։');
  next();
});

let schemaReady = null;
router.use(async (req, res, next) => {
  if (!schemaReady) {
    schemaReady = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS parzban_teachers (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        instructions TEXT NOT NULL DEFAULT '',
        voice TEXT NOT NULL DEFAULT 'hy-AM-AnahitNeural',
        rate INTEGER NOT NULL DEFAULT -8,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS parzban_lessons (
        id SERIAL PRIMARY KEY,
        teacher_id INTEGER NOT NULL REFERENCES parzban_teachers(id) ON DELETE CASCADE,
        title TEXT NOT NULL DEFAULT '',
        messages JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  try {
    await schemaReady;
    next();
  } catch (err) {
    console.error('Parzban schema failed:', err.message);
    fail(res, 500, 'Տուեալների բազան անհասանելի է։');
  }
});

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error('Parzban error:', err);
    if (!res.headersSent) fail(res, 500, 'Սերուերի սխալ։');
  }
};
const idOf = (req) => {
  const id = Number.parseInt(req.params.id, 10);
  return Number.isInteger(id) && id > 0 ? id : null;
};

// ---- teachers ----
router.get('/teachers', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT t.id, t.name, t.subject, t.voice, t.updated_at,
            (SELECT count(*)::int FROM parzban_lessons l WHERE l.teacher_id = t.id) AS lessons
       FROM parzban_teachers t ORDER BY t.updated_at DESC`
  );
  res.json(rows);
}));

router.post('/teachers', wrap(async (req, res) => {
  const b = req.body || {};
  const name = str(b.name, 80).trim();
  if (!name) return fail(res, 400, 'Դասախօսի անունը պարտադիր է։');
  const { rows } = await pool.query(
    `INSERT INTO parzban_teachers (name, subject, instructions, voice, rate)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [name, str(b.subject, 300).trim(), str(b.instructions, 8000), voice(b.voice), rate(b.rate)]
  );
  res.status(201).json(rows[0]);
}));

router.get('/teachers/:id', wrap(async (req, res) => {
  const id = idOf(req);
  const { rows } = await pool.query('SELECT * FROM parzban_teachers WHERE id = $1', [id]);
  if (!rows[0]) return fail(res, 404, 'Դասախօսը չգտնուեց։');
  res.json(rows[0]);
}));

router.put('/teachers/:id', wrap(async (req, res) => {
  const id = idOf(req);
  const b = req.body || {};
  const { rows: found } = await pool.query('SELECT * FROM parzban_teachers WHERE id = $1', [id]);
  const cur = found[0];
  if (!cur) return fail(res, 404, 'Դասախօսը չգտնուեց։');
  const name = b.name === undefined ? cur.name : str(b.name, 80).trim();
  if (!name) return fail(res, 400, 'Դասախօսի անունը պարտադիր է։');
  const { rows } = await pool.query(
    `UPDATE parzban_teachers
        SET name = $2, subject = $3, instructions = $4, voice = $5, rate = $6, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [
      id,
      name,
      b.subject === undefined ? cur.subject : str(b.subject, 300).trim(),
      b.instructions === undefined ? cur.instructions : str(b.instructions, 8000),
      b.voice === undefined ? cur.voice : voice(b.voice, cur.voice),
      b.rate === undefined ? cur.rate : rate(b.rate, cur.rate),
    ]
  );
  res.json(rows[0]);
}));

router.delete('/teachers/:id', wrap(async (req, res) => {
  await pool.query('DELETE FROM parzban_teachers WHERE id = $1', [idOf(req)]);
  res.status(204).end();
}));

// ---- lessons ----
router.get('/lessons', wrap(async (req, res) => {
  const teacher = Number.parseInt(req.query.teacher, 10);
  if (!Number.isInteger(teacher)) return fail(res, 400, 'Նշիր դասախօսին։');
  const { rows } = await pool.query(
    `SELECT id, teacher_id, title, created_at, updated_at, jsonb_array_length(messages) AS turns
       FROM parzban_lessons WHERE teacher_id = $1 ORDER BY updated_at DESC`,
    [teacher]
  );
  res.json(rows);
}));

router.post('/lessons', wrap(async (req, res) => {
  const b = req.body || {};
  const teacher = Number.parseInt(b.teacher_id, 10);
  if (!Number.isInteger(teacher)) return fail(res, 400, 'Նշիր դասախօսին։');
  const { rows: t } = await pool.query('SELECT id FROM parzban_teachers WHERE id = $1', [teacher]);
  if (!t[0]) return fail(res, 404, 'Դասախօսը չգտնուեց։');
  const { rows } = await pool.query(
    'INSERT INTO parzban_lessons (teacher_id, title) VALUES ($1, $2) RETURNING *',
    [teacher, str(b.title, 200).trim() || 'Նոր դաս']
  );
  res.status(201).json(rows[0]);
}));

router.get('/lessons/:id', wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM parzban_lessons WHERE id = $1', [idOf(req)]);
  if (!rows[0]) return fail(res, 404, 'Դասը չգտնուեց։');
  res.json(rows[0]);
}));

router.put('/lessons/:id', wrap(async (req, res) => {
  const id = idOf(req);
  const b = req.body || {};
  const { rows: found } = await pool.query('SELECT * FROM parzban_lessons WHERE id = $1', [id]);
  const cur = found[0];
  if (!cur) return fail(res, 404, 'Դասը չգտնուեց։');
  let messages = cur.messages;
  if (b.messages !== undefined) {
    if (!Array.isArray(b.messages)) return fail(res, 400, 'Սխալ հաղորդագրութիւններ։');
    messages = b.messages.slice(-400).map((m) => ({
      role: m && m.role === 'assistant' ? 'assistant' : 'user',
      content: str(m && m.content, 60000),
    }));
  }
  const title = b.title === undefined ? cur.title : str(b.title, 200).trim() || cur.title;
  const { rows } = await pool.query(
    `UPDATE parzban_lessons SET title = $2, messages = $3::jsonb, updated_at = now()
      WHERE id = $1 RETURNING id, title, updated_at`,
    [id, title, JSON.stringify(messages)]
  );
  res.json(rows[0]);
}));

router.delete('/lessons/:id', wrap(async (req, res) => {
  await pool.query('DELETE FROM parzban_lessons WHERE id = $1', [idOf(req)]);
  res.status(204).end();
}));

module.exports = router;
