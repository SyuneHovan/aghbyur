// --- HARTSAKHAGH ---
// Backend of the Հարցախաղ site (github.com/SyuneHovan/hartsakhagh): accounts, each user's own
// quizzes, and live games that players join from their phones with a code or a QR code.
// The site reaches these routes through its own /api/* rewrites.
//
// Env vars (aghbyur project):
//   HARTSAKHAGH_DATABASE_URL   optional: database (otherwise the Ojakh database)
// Tables are created on first use; all start with hartsakhagh_.
const express = require('express');
const { Pool } = require('pg');
const { randomBytes, scryptSync, timingSafeEqual } = require('crypto');

const router = express.Router();

let pool;
function getPool() {
  if (!pool) {
    const url = process.env.HARTSAKHAGH_DATABASE_URL || process.env.OJAKH_DATABASE_URL || '';
    pool = new Pool({
      connectionString: url,
      // A local database (for development) has no SSL.
      ssl: /@(localhost|127\.0\.0\.1)[:/]|sslmode=disable/.test(url) ? false : { rejectUnauthorized: false },
      max: 3,
    });
  }
  return pool;
}

// The tables are made on first use, so a new database needs no setup.
let ready;
function db() {
  ready ||= getPool().query(`
    CREATE TABLE IF NOT EXISTS hartsakhagh_users (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL,
      pass_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE UNIQUE INDEX IF NOT EXISTS hartsakhagh_users_username ON hartsakhagh_users (lower(username));
    CREATE TABLE IF NOT EXISTS hartsakhagh_sessions (
      token TEXT PRIMARY KEY,
      user_id INT NOT NULL REFERENCES hartsakhagh_users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS hartsakhagh_quizzes (
      id SERIAL PRIMARY KEY,
      user_id INT NOT NULL REFERENCES hartsakhagh_users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      questions JSONB NOT NULL DEFAULT '[]',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS hartsakhagh_quizzes_user ON hartsakhagh_quizzes (user_id);
    CREATE TABLE IF NOT EXISTS hartsakhagh_games (
      id SERIAL PRIMARY KEY,
      pin TEXT NOT NULL,
      user_id INT NOT NULL REFERENCES hartsakhagh_users(id) ON DELETE CASCADE,
      quiz_id INT,
      quiz JSONB NOT NULL,
      phase TEXT NOT NULL DEFAULT 'lobby',
      q_index INT NOT NULL DEFAULT -1,
      q_start TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS hartsakhagh_games_pin ON hartsakhagh_games (pin) WHERE phase <> 'ended';
    CREATE TABLE IF NOT EXISTS hartsakhagh_players (
      id SERIAL PRIMARY KEY,
      game_id INT NOT NULL REFERENCES hartsakhagh_games(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      token TEXT NOT NULL,
      score INT NOT NULL DEFAULT 0,
      streak INT NOT NULL DEFAULT 0,
      joined_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE UNIQUE INDEX IF NOT EXISTS hartsakhagh_players_name ON hartsakhagh_players (game_id, lower(name));
    CREATE TABLE IF NOT EXISTS hartsakhagh_answers (
      game_id INT NOT NULL REFERENCES hartsakhagh_games(id) ON DELETE CASCADE,
      player_id INT NOT NULL REFERENCES hartsakhagh_players(id) ON DELETE CASCADE,
      q_index INT NOT NULL,
      choice INT NOT NULL,
      correct BOOLEAN NOT NULL,
      points INT NOT NULL,
      ms INT NOT NULL,
      PRIMARY KEY (game_id, player_id, q_index));
  `).catch((e) => { ready = null; throw e; });
  return ready.then(() => getPool());
}

const token = () => randomBytes(24).toString('base64url');

function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 32).toString('hex')}`;
}

function checkPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const a = scryptSync(password, salt, 32);
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

// The signed-in user from the Authorization header, or null.
async function currentUser(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const pool = await db();
  const { rows } = await pool.query(
    'SELECT u.id, u.username FROM hartsakhagh_sessions s JOIN hartsakhagh_users u ON u.id = s.user_id WHERE s.token = $1', [m[1]]);
  return rows[0] || null;
}

async function requireUser(req, res) {
  const user = await currentUser(req);
  if (!user) res.status(401).json({ error: 'Մուտք գործիր' });
  return user;
}

function body(req) {
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch { return {}; } }
  return req.body || {};
}

// Runs a handler and turns a thrown error into a 500 with an Armenian message.
function route(handler) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      await handler(req, res);
    } catch (error) {
      console.error(error);
      if (!res.headersSent) res.status(500).json({ error: 'Սերուերի սխալ․ փորձիր կրկին' });
    }
  };
}

// Checks a quiz sent from the editor and keeps only the known fields.
function cleanQuiz(input) {
  const title = String(input?.title || '').trim().slice(0, 120);
  const questions = (Array.isArray(input?.questions) ? input.questions : []).slice(0, 100).map((q) => {
    const options = (Array.isArray(q?.options) ? q.options : []).slice(0, 4).map((o) => String(o ?? '').trim().slice(0, 120));
    const time = [5, 10, 20, 30, 60, 90].includes(Number(q?.time)) ? Number(q.time) : 20;
    const answer = Number.isInteger(q?.answer) ? q.answer : 0;
    return { q: String(q?.q || '').trim().slice(0, 300), options, answer, time };
  });
  return { title, questions };
}

// Drops empty answers before a game, keeping the right one pointed at.
function compactQuiz(quiz) {
  return {
    title: quiz.title,
    questions: quiz.questions.map((q) => {
      const kept = q.options.map((text, i) => ({ text, i })).filter((o) => o.text);
      return { ...q, options: kept.map((o) => o.text), answer: kept.findIndex((o) => o.i === q.answer) };
    }),
  };
}

// What is missing before a quiz can be played, or null.
function quizProblem(quiz) {
  if (!quiz.title) return 'Հարցախաղի անունը դատարկ է';
  if (!quiz.questions.length) return 'Աւելացրու գոնէ մէկ հարց';
  for (const [i, q] of quiz.questions.entries()) {
    if (!q.q) return `${i + 1}-րդ հարցի տեքստը դատարկ է`;
    if (q.options.filter(Boolean).length < 2) return `${i + 1}-րդ հարցին պէտք է գոնէ երկու պատասխան`;
    if (!q.options[q.answer]) return `${i + 1}-րդ հարցի ճիշտ պատասխանը նշուած չէ`;
  }
  return null;
}

// The example quiz every new account starts with.
const SAMPLE_QUIZ = {
  title: 'Փորձնական հարցախաղ',
  questions: [
    { q: 'Ո՞րն է Հայաստանի ամենաբարձր լեռը։', options: ['Արագած', 'Արարատ', 'Աժդահակ', 'Կապուտջուղ'], answer: 0, time: 20 },
    { q: 'Ո՞վ է ստեղծել հայոց այբուբենը։', options: ['Մովսէս Խորենացի', 'Մեսրոպ Մաշտոց', 'Գրիգոր Նարեկացի', 'Սահակ Պարթեւ'], answer: 1, time: 20 },
    { q: 'Քանի՞ լար ունի դասական կիթառը։', options: ['4', '7', '6', '12'], answer: 2, time: 10 },
    { q: 'Ո՞րն է Արեգակնային համակարգի ամենամեծ մոլորակը։', options: ['Սատուրն', 'Երկիր', 'Նեպտուն', 'Յուպիտեր'], answer: 3, time: 20 },
    { q: 'Սեւանը Հայաստանի ամենամեծ լիճն է։', options: ['Ճիշտ է', 'Սխալ է'], answer: 0, time: 10 },
  ],
};

// ---------- /auth ----------

// POST ?action=signup|login|logout, GET ?action=me
const auth = route(async (req, res) => {
  const action = req.query.action;
  const pool = await db();

  if (action === 'me') {
    const user = await currentUser(req);
    return res.status(user ? 200 : 401).json(user ? { user } : { error: 'Մուտք գործիր' });
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  if (action === 'logout') {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (m) await pool.query('DELETE FROM hartsakhagh_sessions WHERE token = $1', [m[1]]);
    return res.status(200).json({ ok: true });
  }

  const { username = '', password = '' } = body(req);
  const name = String(username).trim();
  if (name.length < 3 || name.length > 32) return res.status(400).json({ error: 'Անունը պէտք է լինի 3-ից 32 նիշ' });
  if (String(password).length < 6) return res.status(400).json({ error: 'Գաղտնաբառը պէտք է լինի առնուազն 6 նիշ' });

  let user;
  if (action === 'signup') {
    const taken = await pool.query('SELECT 1 FROM hartsakhagh_users WHERE lower(username) = lower($1)', [name]);
    if (taken.rowCount) return res.status(409).json({ error: 'Այս անունն արդէն զբաղուած է' });
    const { rows } = await pool.query(
      'INSERT INTO hartsakhagh_users (username, pass_hash) VALUES ($1, $2) RETURNING id, username', [name, hashPassword(String(password))]);
    user = rows[0];
    // Every new account starts with one example quiz to try at once.
    await pool.query('INSERT INTO hartsakhagh_quizzes (user_id, title, questions) VALUES ($1, $2, $3)',
      [user.id, SAMPLE_QUIZ.title, JSON.stringify(SAMPLE_QUIZ.questions)]);
  } else if (action === 'login') {
    const { rows } = await pool.query('SELECT id, username, pass_hash FROM hartsakhagh_users WHERE lower(username) = lower($1)', [name]);
    if (!rows[0] || !checkPassword(String(password), rows[0].pass_hash)) {
      return res.status(401).json({ error: 'Սխալ անուն կամ գաղտնաբառ' });
    }
    user = { id: rows[0].id, username: rows[0].username };
  } else {
    return res.status(400).json({ error: 'Անյայտ գործողութիւն' });
  }

  const t = token();
  await pool.query('INSERT INTO hartsakhagh_sessions (token, user_id) VALUES ($1, $2)', [t, user.id]);
  return res.status(200).json({ token: t, user });
});

// ---------- /quizzes ----------

// Only the signed-in user's own quizzes: every query is limited to user_id.
// GET            → list
// GET ?id=       → one quiz
// POST           → save (with id: update, without: create)
// POST ?action=delete&id=
const quizzes = route(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const pool = await db();
  const id = Number(req.query.id) || null;

  if (req.method === 'GET') {
    if (id) {
      const { rows } = await pool.query('SELECT id, title, questions, updated_at FROM hartsakhagh_quizzes WHERE id = $1 AND user_id = $2', [id, user.id]);
      return rows[0] ? res.status(200).json({ quiz: rows[0] }) : res.status(404).json({ error: 'Հարցախաղը չգտնուեց' });
    }
    const { rows } = await pool.query(
      `SELECT q.id, q.title, jsonb_array_length(q.questions) AS count, q.updated_at,
              (SELECT count(*) FROM hartsakhagh_games g WHERE g.quiz_id = q.id)::int AS plays
         FROM hartsakhagh_quizzes q WHERE q.user_id = $1 ORDER BY q.updated_at DESC`, [user.id]);
    return res.status(200).json({ quizzes: rows });
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  if (req.query.action === 'delete') {
    const { rowCount } = await pool.query('DELETE FROM hartsakhagh_quizzes WHERE id = $1 AND user_id = $2', [id, user.id]);
    return rowCount ? res.status(200).json({ ok: true }) : res.status(404).json({ error: 'Հարցախաղը չգտնուեց' });
  }

  if (req.query.action === 'copy') {
    const { rows } = await pool.query(
      `INSERT INTO hartsakhagh_quizzes (user_id, title, questions)
       SELECT user_id, title || ' (պատճէն)', questions FROM hartsakhagh_quizzes WHERE id = $1 AND user_id = $2 RETURNING id`, [id, user.id]);
    return rows[0] ? res.status(200).json({ id: rows[0].id }) : res.status(404).json({ error: 'Հարցախաղը չգտնուեց' });
  }

  const quiz = cleanQuiz(body(req));
  if (!quiz.title) quiz.title = 'Անանուն հարցախաղ';
  if (id) {
    const { rowCount } = await pool.query(
      'UPDATE hartsakhagh_quizzes SET title = $1, questions = $2, updated_at = now() WHERE id = $3 AND user_id = $4',
      [quiz.title, JSON.stringify(quiz.questions), id, user.id]);
    return rowCount ? res.status(200).json({ id }) : res.status(404).json({ error: 'Հարցախաղը չգտնուեց' });
  }
  const { rows } = await pool.query(
    'INSERT INTO hartsakhagh_quizzes (user_id, title, questions) VALUES ($1, $2, $3) RETURNING id', [user.id, quiz.title, JSON.stringify(quiz.questions)]);
  return res.status(200).json({ id: rows[0].id });
});

// ---------- /game ----------

// A live game. The host's screen and the players' phones ask for the state about once a second.
//
// Phases: lobby → question → reveal → board → question … → ended
//
// Host (signed in, owns the game):
//   POST ?action=create {quizId}         GET ?action=host&id=
//   POST ?action=start|reveal|board|next|end|kick&id=
// Players (no account, a token per game):
//   GET ?action=peek&pin=   POST ?action=join {pin, name}
//   GET ?action=play&token= POST ?action=answer {token, qIndex, choice}

const READY_MS = 3000; // the "get ready" countdown before the answers open

async function newPin(pool) {
  for (let i = 0; i < 20; i++) {
    const pin = String(100000 + Math.floor(Math.random() * 900000));
    const { rowCount } = await pool.query("SELECT 1 FROM hartsakhagh_games WHERE pin = $1 AND phase <> 'ended'", [pin]);
    if (!rowCount) return pin;
  }
  throw new Error('no free pin');
}

const live = "phase <> 'ended' AND created_at > now() - interval '12 hours'";

async function hostGame(pool, req, res, user) {
  const { rows } = await pool.query('SELECT * FROM hartsakhagh_games WHERE id = $1 AND user_id = $2', [Number(req.query.id), user.id]);
  if (!rows[0]) res.status(404).json({ error: 'Խաղը չգտնուեց' });
  return rows[0];
}

// Ends the open question: no more answers, and players who did not answer right lose their streak.
async function reveal(pool, game) {
  const { rowCount } = await pool.query(
    "UPDATE hartsakhagh_games SET phase = 'reveal' WHERE id = $1 AND phase = 'question' AND q_index = $2", [game.id, game.q_index]);
  if (rowCount) {
    await pool.query(
      `UPDATE hartsakhagh_players SET streak = 0 WHERE game_id = $1 AND id NOT IN
         (SELECT player_id FROM hartsakhagh_answers WHERE game_id = $1 AND q_index = $2 AND correct)`, [game.id, game.q_index]);
  }
}

async function hostState(pool, game) {
  const quiz = game.quiz;
  const q = quiz.questions[game.q_index];
  const players = (await pool.query(
    'SELECT id, name, score, streak FROM hartsakhagh_players WHERE game_id = $1 ORDER BY score DESC, joined_at', [game.id])).rows;
  const answers = game.q_index >= 0 ? (await pool.query(
    'SELECT player_id, choice, correct, points FROM hartsakhagh_answers WHERE game_id = $1 AND q_index = $2', [game.id, game.q_index])).rows : [];

  // Close the question by itself once time is up or everyone has answered.
  if (game.phase === 'question' && q) {
    const end = new Date(game.q_start).getTime() + q.time * 1000 + 600;
    if (Date.now() >= end || (players.length && answers.length >= players.length)) {
      await reveal(pool, game);
      game.phase = 'reveal';
    }
  }

  const gained = Object.fromEntries(answers.map((a) => [a.player_id, a.points]));
  const counts = q ? q.options.map((_, i) => answers.filter((a) => a.choice === i).length) : [];
  return {
    id: game.id, quizId: game.quiz_id, pin: game.pin, phase: game.phase, title: quiz.title, total: quiz.questions.length,
    qIndex: game.q_index, serverNow: Date.now(), startAt: game.q_start ? new Date(game.q_start).getTime() : null,
    question: q || null,
    answered: answers.length,
    counts: game.phase === 'question' ? null : counts,
    players: players.map((p) => ({ ...p, gained: gained[p.id] || 0 })),
  };
}

async function playerState(pool, player) {
  const { rows: [game] } = await pool.query('SELECT * FROM hartsakhagh_games WHERE id = $1', [player.game_id]);
  if (!game) return null;
  const q = game.quiz.questions[game.q_index];
  const { rows: [rank] } = await pool.query(
    `SELECT r, n FROM (SELECT id, rank() OVER (ORDER BY score DESC) AS r, count(*) OVER () AS n
       FROM hartsakhagh_players WHERE game_id = $1) t WHERE id = $2`, [game.id, player.id]);
  const mine = game.q_index >= 0 ? (await pool.query(
    'SELECT choice, correct, points FROM hartsakhagh_answers WHERE game_id = $1 AND player_id = $2 AND q_index = $3',
    [game.id, player.id, game.q_index])).rows[0] : null;
  const open = game.phase === 'question';
  let podium = null;
  if (game.phase === 'ended') {
    podium = (await pool.query('SELECT name, score FROM hartsakhagh_players WHERE game_id = $1 ORDER BY score DESC, joined_at LIMIT 3', [game.id])).rows;
  }
  return {
    phase: game.phase, title: game.quiz.title, total: game.quiz.questions.length, qIndex: game.q_index,
    serverNow: Date.now(), startAt: game.q_start ? new Date(game.q_start).getTime() : null,
    question: q && ['question', 'reveal'].includes(game.phase) ? { q: q.q, options: q.options, time: q.time } : null,
    correct: q && !open ? q.answer : null,
    me: { name: player.name, score: player.score, streak: player.streak, rank: Number(rank?.r || 0), of: Number(rank?.n || 0) },
    mine: mine ? (open ? { choice: mine.choice } : mine) : null,
    podium,
  };
}

const game = route(async (req, res) => {
  const pool = await db();
  const action = req.query.action;
  const input = req.method === 'POST' ? body(req) : {};

  // ---------- players ----------
  if (action === 'peek') {
    const { rows } = await pool.query(`SELECT quiz->>'title' AS title, phase FROM hartsakhagh_games WHERE pin = $1 AND ${live}`, [String(req.query.pin || '')]);
    return rows[0] ? res.status(200).json(rows[0]) : res.status(404).json({ error: 'Այս կոդով խաղ չկայ' });
  }

  if (action === 'join') {
    const name = String(input.name || '').trim().replace(/\s+/g, ' ').slice(0, 20);
    if (!name) return res.status(400).json({ error: 'Գրիր անունդ' });
    const { rows: [game] } = await pool.query(`SELECT id FROM hartsakhagh_games WHERE pin = $1 AND ${live}`, [String(input.pin || '')]);
    if (!game) return res.status(404).json({ error: 'Այս կոդով խաղ չկայ' });
    const t = token();
    const { rows } = await pool.query(
      'INSERT INTO hartsakhagh_players (game_id, name, token) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id', [game.id, name, t]);
    if (!rows[0]) return res.status(409).json({ error: 'Այս անունով խաղացող արդէն կայ' });
    return res.status(200).json({ token: t });
  }

  if (action === 'play' || action === 'answer') {
    const t = String(action === 'play' ? req.query.token : input.token || '');
    const { rows: [player] } = await pool.query('SELECT * FROM hartsakhagh_players WHERE token = $1', [t]);
    if (!player) return res.status(404).json({ error: 'Դու այլեւս խաղում չես', gone: true });

    if (action === 'answer') {
      const { rows: [game] } = await pool.query('SELECT * FROM hartsakhagh_games WHERE id = $1', [player.game_id]);
      const q = game?.quiz.questions[game.q_index];
      if (!q || game.phase !== 'question' || Number(input.qIndex) !== game.q_index) {
        return res.status(409).json({ error: 'Հարցն արդէն փակ է' });
      }
      const ms = Date.now() - new Date(game.q_start).getTime();
      if (ms < 0 || ms > q.time * 1000 + 800) return res.status(409).json({ error: 'Ժամանակն աւարտուել է' });
      const choice = Number(input.choice);
      if (!Number.isInteger(choice) || choice < 0 || choice >= q.options.length || !q.options[choice]) {
        return res.status(400).json({ error: 'Սխալ պատասխան' });
      }
      const correct = choice === q.answer;
      const speed = Math.max(0, 1 - ms / (q.time * 1000));
      const points = correct ? Math.round(500 + 500 * speed) + Math.min(player.streak, 5) * 100 : 0;
      const { rowCount } = await pool.query(
        'INSERT INTO hartsakhagh_answers (game_id, player_id, q_index, choice, correct, points, ms) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
        [game.id, player.id, game.q_index, choice, correct, points, ms]);
      if (!rowCount) return res.status(409).json({ error: 'Արդէն պատասխանել ես' });
      if (correct) await pool.query('UPDATE hartsakhagh_players SET score = score + $1, streak = streak + 1 WHERE id = $2', [points, player.id]);
      return res.status(200).json({ ok: true });
    }

    const state = await playerState(pool, player);
    return state ? res.status(200).json(state) : res.status(404).json({ error: 'Խաղն աւարտուել է', gone: true });
  }

  // ---------- host ----------
  const user = await requireUser(req, res);
  if (!user) return;

  if (action === 'create') {
    const { rows: [row] } = await pool.query('SELECT title, questions FROM hartsakhagh_quizzes WHERE id = $1 AND user_id = $2', [Number(input.quizId), user.id]);
    if (!row) return res.status(404).json({ error: 'Հարցախաղը չգտնուեց' });
    const quiz = cleanQuiz(row);
    const problem = quizProblem(quiz);
    if (problem) return res.status(400).json({ error: problem });
    const playable = compactQuiz(quiz);
    // Close this host's older games of the same quiz, so their pins free up.
    await pool.query("UPDATE hartsakhagh_games SET phase = 'ended' WHERE user_id = $1 AND quiz_id = $2 AND phase = 'lobby'", [user.id, Number(input.quizId)]);
    const pin = await newPin(pool);
    const { rows } = await pool.query(
      'INSERT INTO hartsakhagh_games (pin, user_id, quiz_id, quiz) VALUES ($1, $2, $3, $4) RETURNING id', [pin, user.id, Number(input.quizId), JSON.stringify(playable)]);
    return res.status(200).json({ id: rows[0].id, pin });
  }

  const game = await hostGame(pool, req, res, user);
  if (!game) return;

  if (action === 'host') return res.status(200).json(await hostState(pool, game));
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const total = game.quiz.questions.length;
  const ask = (index) => pool.query(
    `UPDATE hartsakhagh_games SET phase = 'question', q_index = $2, q_start = now() + interval '${READY_MS} milliseconds' WHERE id = $1`, [game.id, index]);

  if (action === 'start' && game.phase === 'lobby') await ask(0);
  else if (action === 'reveal' && game.phase === 'question') await reveal(pool, game);
  else if (action === 'board' && game.phase === 'reveal') await pool.query("UPDATE hartsakhagh_games SET phase = 'board' WHERE id = $1", [game.id]);
  else if (action === 'next' && ['reveal', 'board'].includes(game.phase)) {
    if (game.q_index + 1 < total) await ask(game.q_index + 1);
    else await pool.query("UPDATE hartsakhagh_games SET phase = 'ended' WHERE id = $1", [game.id]);
  } else if (action === 'end') await pool.query("UPDATE hartsakhagh_games SET phase = 'ended' WHERE id = $1", [game.id]);
  else if (action === 'kick') await pool.query('DELETE FROM hartsakhagh_players WHERE id = $1 AND game_id = $2', [Number(input.playerId), game.id]);

  const { rows: [fresh] } = await pool.query('SELECT * FROM hartsakhagh_games WHERE id = $1', [game.id]);
  return res.status(200).json(await hostState(pool, fresh));
});

router.all('/auth', auth);
router.all('/quizzes', quizzes);
router.all('/game', game);

module.exports = router;
