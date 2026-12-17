require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const { put } = require('@vercel/blob');

const app = express();
app.use(express.json({ limit: '5mb' }));

// --- OJAKH WRITE PROTECTION ---
// Reading is open to everyone. Creating, editing, deleting and uploading need the
// admin key, sent in the "x-admin-key" header. The key is set in Vercel as the
// OJAKH_ADMIN_KEY environment variable. If it is not set, all writes are refused.
const { timingSafeEqual, createHash } = require('crypto');

const READ_ONLY_POSTS = new Set(['/recipes/find-by-ingredients']);

function keysMatch(given, expected) {
  const a = createHash('sha256').update(String(given)).digest();
  const b = createHash('sha256').update(String(expected)).digest();
  return timingSafeEqual(a, b);
}

app.use('/ojakh', (req, res, next) => {
  const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (!isWrite || (req.method === 'POST' && READ_ONLY_POSTS.has(req.path))) {
    return next();
  }

  const expected = process.env.OJAKH_ADMIN_KEY;
  if (!expected) {
    return res.status(503).json({ error: 'Editing is not configured on the server.' });
  }

  const given = req.get('x-admin-key');
  if (!given || !keysMatch(given, expected)) {
    return res.status(401).json({ error: 'Wrong or missing admin password.' });
  }

  next();
});

const nvagPool = new Pool({
  connectionString: process.env.NVAG_DATABASE_URL,
});

const ojakhPool = new Pool({
  connectionString: process.env.OJAKH_DATABASE_URL,
});

app.get('/', (req, res) => {
  res.send('Welcome to the Ojakh Recipe API!');
});

// --- SCHEMA ---
// Recipes have an optional "notes" list (same shape as steps: { header, description }),
// for tips, variations, storage and the like. Added once, if the column is missing.
let schemaReady = null;
app.use('/ojakh', async (req, res, next) => {
  if (!schemaReady) {
    schemaReady = (async () => {
      await ojakhPool.query("ALTER TABLE recipes ADD COLUMN IF NOT EXISTS notes JSONB NOT NULL DEFAULT '[]'::jsonb");
      // Several categories per recipe, like tags. "category" keeps the first one
      // (used for the cover drawing and colour).
      await ojakhPool.query("ALTER TABLE recipes ADD COLUMN IF NOT EXISTS categories TEXT[] NOT NULL DEFAULT '{}'");
      // Which part of the cover photo shows: { x, y } in %, zoom 1–3.
      await ojakhPool.query('ALTER TABLE recipes ADD COLUMN IF NOT EXISTS cover_position JSONB');
      // Ingredients keep the order they were written in.
      await ojakhPool.query('ALTER TABLE recipe_ingredients ADD COLUMN IF NOT EXISTS position INTEGER');
      await restoreIngredientOrder();
      await ojakhPool.query(
        "UPDATE recipes SET categories = ARRAY[lower(trim(category))] WHERE cardinality(categories) = 0 AND coalesce(trim(category), '') <> ''"
      );
    })().catch((err) => {
        console.error('Could not add notes column:', err.message);
        schemaReady = null;
      });
  }
  await schemaReady;
  next();
});

// Trimmed, lower-case, no duplicates or blanks. Accepts an array, or falls back to
// the single "category" an older app sends.
function cleanCategories(categories, category) {
  const list = Array.isArray(categories) ? categories : category ? [category] : [];
  const seen = new Set();
  for (const c of list) {
    const tag = String(c || '').trim().toLowerCase();
    if (tag) seen.add(tag);
  }
  return [...seen];
}

// One-time fix: before "position" existed, ingredients came back in no set order
// (and saving from the app kept that shuffled order). Put the recipes added from
// ojakh-seed back in their written order. Only rows without a position are
// touched, so this does nothing once it has run; extra ingredients go last.
const ORIGINAL_INGREDIENT_ORDER = {"13": ["դառը շոկոլադ", "կարագ", "ձու", "շաքարաւազ", "ալիւր", "կակաօ"], "15": ["բանան", "ձու", "շաքարաւազ", "ձէթ", "թթխմոր", "վանիլ", "ալիւր", "սոդա", "փխրեցուցիչ", "դարչին", "աղ"], "16": ["կարմիր ոսպ", "սոխ", "գազար", "ձէթ", "սխտոր", "տոմատի մածուկ", "զիրա", "հաւի արգանակ", "աղ", "կիտրոն", "կարագ", "պապրիկա", "չոր անանուխ"], "17": ["կանաչ ոսպ", "դափնու տերեւ", "սխտոր", "աղ", "դդում", "կարմիր սոխ", "ձիթապտղի իւղ", "նարշարաբ", "կիտրոն", "մածուն", "ընկոյզ"], "18": ["կանաչ ոսպ", "դափնու տերեւ", "սխտոր", "աղ", "մաղադանոս", "սամիթ", "կանաչ սոխ", "կարմիր սոխ", "ձիթապտղի իւղ", "կիտրոն", "սումախ"], "19": ["հաւի ազդր", "ջուր", "դափնու տերեւ", "եփած լոբի", "գազար", "սոխ", "կարտոֆիլ", "կիտրոն", "սամիթ", "սխտոր", "աղ"], "20": ["եփած լոբի", "դդում", "կարմիր սոխ", "ձիթապտղի իւղ", "գինձ", "աղ", "մածուն", "սխտոր", "չոր անանուխ", "կիտրոն", "նուռ", "համեմ"], "21": ["բրինձ", "ջուր", "եփած լոբի", "գազար", "սոխ", "ձէթ", "զիրա", "աղ", "սամիթ", "մածուն"], "22": ["ձու", "կաթ", "թթխմոր", "ալիւր", "շաքարաւազ", "աղ", "վանիլ", "կարագ", "խնձոր", "դարչին", "հատապտուղ"], "23": ["թթխմոր", "ձու", "կաթ", "շաքարաւազ", "վանիլ", "սոդա", "մածուն", "հատապտուղ"], "24": ["շաքարաւազ", "նարինջ", "ձու", "թթուասեր", "թթխմոր", "ձէթ", "դարչին", "կոճապղպեղ", "մշկընկոյզ", "մեխակ", "սեւ պղպեղ", "ալիւր", "սոդա", "փխրեցուցիչ", "աղ"]};
async function restoreIngredientOrder() {
  for (const [recipeId, names] of Object.entries(ORIGINAL_INGREDIENT_ORDER)) {
    await ojakhPool.query(
      `UPDATE recipe_ingredients ri SET position = array_position($2::text[], i.name) - 1
       FROM ingredients i
       WHERE ri.ingredient_id = i.id AND ri.recipe_id = $1 AND ri.position IS NULL
         AND i.name = ANY($2::text[])`,
      [Number(recipeId), names]
    );
  }
}

// { x, y, zoom } kept in range, or null.
function cleanPosition(p) {
  if (!p || typeof p !== 'object') return null;
  const clamp = (v, min, max, d) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
  };
  return { x: clamp(p.x, 0, 100, 50), y: clamp(p.y, 0, 100, 50), zoom: clamp(p.zoom, 1, 3, 1) };
}

// Keeps only notes that have some text.
function cleanNotes(notes) {
  if (!Array.isArray(notes)) return null;
  return notes
    .map((n) => ({ header: String(n?.header || '').trim(), description: String(n?.description || '').trim() }))
    .filter((n) => n.header || n.description);
}

// Inserts one recipe with its ingredients. Runs inside the caller's transaction.
async function insertRecipe(client, { title, category, categories, cover_image_url, cover_position, ingredients = [], steps = [], notes = [] }) {
  const tags = cleanCategories(categories, category);
  const position = cleanPosition(cover_position);
  const recipeQuery = 'INSERT INTO recipes (title, category, categories, cover_image_url, steps, notes, cover_position) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id';
  const recipeResult = await client.query(recipeQuery, [title, tags[0] || null, tags, cover_image_url || null, JSON.stringify(steps), JSON.stringify(cleanNotes(notes) || []), position ? JSON.stringify(position) : null]);
  const recipeId = recipeResult.rows[0].id;

  for (const [position, ing] of ingredients.entries()) {
    if (ing.name) {
      const ingQuery = 'INSERT INTO ingredients (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id';
      const ingResult = await client.query(ingQuery, [ing.name.toLowerCase()]);
      const ingredientId = ingResult.rows[0].id;

      const recipeIngQuery = 'INSERT INTO recipe_ingredients (recipe_id, ingredient_id, amount, position) VALUES ($1, $2, $3, $4)';
      await client.query(recipeIngQuery, [recipeId, ingredientId, ing.amount, position]);
    }
  }
  return recipeId;
}

// --- TEMPORARY: RECIPES ADDED THROUGH GIT ---
// Every .json file in ojakh-seed/ is a recipe. On the first /ojakh request after a
// deploy, each file is applied once per version of its content:
//  - a new file adds its recipe (or updates one with the same title);
//  - a changed file updates the recipe it created (the photo is kept unless the
//    file sets one);
//  - an unchanged file does nothing, so edits made in the app are kept;
//  - if the recipe was deleted in the app, it is not brought back.
// Nothing here is reachable from outside; only someone who can push to this repo can
// add recipes. To turn this off: delete the ojakh-seed folder (or this block and the
// middleware below). The ojakh_seed_log table can be dropped afterwards.
const fs = require('fs');
const path = require('path');
let seedDone = null;

async function replaceIngredients(client, recipeId, ingredients = []) {
  await client.query('DELETE FROM recipe_ingredients WHERE recipe_id = $1', [recipeId]);
  for (const [position, ing] of ingredients.entries()) {
    if (!ing.name) continue;
    const ingResult = await client.query(
      'INSERT INTO ingredients (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id',
      [ing.name.toLowerCase()]
    );
    await client.query(
      'INSERT INTO recipe_ingredients (recipe_id, ingredient_id, amount, position) VALUES ($1, $2, $3, $4)',
      [recipeId, ingResult.rows[0].id, ing.amount, position]
    );
  }
}

const norm = (v) => String(v ?? '').trim();
async function stepsPatchApplies(client, recipeId, patch) {
  const row = (await client.query('SELECT steps FROM recipes WHERE id = $1', [recipeId])).rows[0];
  if (!row) return false;
  const current = typeof row.steps === 'string' ? JSON.parse(row.steps || '[]') : row.steps || [];
  const a = JSON.stringify(current.map((st) => [norm(st.header), norm(st.description)]));
  const b = JSON.stringify((patch.expect_steps || []).map((st) => [norm(st.header), norm(st.description)]));
  if (a !== b) return false;
  if (patch.expect_ingredients) {
    const ings = (
      await client.query(
        'SELECT i.name, ri.amount FROM recipe_ingredients ri JOIN ingredients i ON i.id = ri.ingredient_id WHERE ri.recipe_id = $1',
        [recipeId]
      )
    ).rows.map((r) => `${norm(r.name)}|${norm(r.amount)}`).sort();
    const want = patch.expect_ingredients.map((r) => `${norm(r.name).toLowerCase()}|${norm(r.amount)}`).sort();
    if (JSON.stringify(ings) !== JSON.stringify(want)) return false;
  }
  return true;
}

async function seedRecipes() {
  const dir = path.join(__dirname, 'ojakh-seed');
  if (!fs.existsSync(dir)) return;
  await ojakhPool.query(
    'CREATE TABLE IF NOT EXISTS ojakh_seed_log (file TEXT PRIMARY KEY, hash TEXT NOT NULL, recipe_id INTEGER)'
  );
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  for (const file of files) {
    const raw = fs.readFileSync(path.join(dir, file), 'utf8');
    const hash = createHash('sha256').update(raw).digest('hex');
    const recipe = JSON.parse(raw);
    const client = await ojakhPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(724501)');
      const log = (await client.query('SELECT hash, recipe_id FROM ojakh_seed_log WHERE file = $1', [file])).rows[0];
      if (log && log.hash === hash) {
        await client.query('COMMIT');
        continue;
      }

      // A "patch" file rewrites only the steps of one recipe, and only if its
      // steps and ingredients are still exactly as expected (nobody edited them
      // in the app meanwhile); otherwise it leaves the recipe alone.
      if (recipe.patch) {
        const target = Number(recipe.patch.recipe_id);
        // "replace": [[old, new], …] edits phrases inside the current steps, so
        // changes made in the app elsewhere in the text are kept.
        if (Array.isArray(recipe.patch.replace)) {
          const row = (await client.query('SELECT steps FROM recipes WHERE id = $1', [target])).rows[0];
          if (row) {
            const steps = typeof row.steps === 'string' ? JSON.parse(row.steps || '[]') : row.steps || [];
            let applied = 0;
            for (const [from, to] of recipe.patch.replace) {
              const byHeader = steps.find((x) => String(x.header || '') === from);
              const st = byHeader || steps.find((x) => String(x.description || '').includes(from));
              if (byHeader) {
                byHeader.header = to;
                applied++;
              } else if (st) {
                st.description = st.description.replace(from, to);
                applied++;
              }
            }
            // "remove": ["<step header>", …]
            for (const h of recipe.patch.remove || []) {
              const at = steps.findIndex((x) => String(x.header || '') === h);
              if (at >= 0) {
                steps.splice(at, 1);
                applied++;
              }
            }
            // "ingredient_amount": [["<name>", "<new amount>"], …]
            for (const [name, amount] of recipe.patch.ingredient_amount || []) {
              const r = await client.query(
                `UPDATE recipe_ingredients ri SET amount = $3 FROM ingredients i
                 WHERE ri.ingredient_id = i.id AND ri.recipe_id = $1 AND i.name = $2`,
                [target, String(name).toLowerCase(), amount]
              );
              applied += r.rowCount ? 1 : 0;
            }
            // "insert": [{ before: "<step header>", step: { header, description } }]
            for (const { before, step } of recipe.patch.insert || []) {
              const at = steps.findIndex((x) => String(x.header || '') === before);
              steps.splice(at >= 0 ? at : 0, 0, step);
              applied++;
            }
            await client.query('UPDATE recipes SET steps = $1 WHERE id = $2', [JSON.stringify(steps), target]);
            // "notes_replace": [[old, new], …] — the same, inside the notes.
            if (Array.isArray(recipe.patch.notes_replace)) {
              const nrow = (await client.query('SELECT notes FROM recipes WHERE id = $1', [target])).rows[0];
              const notes = typeof nrow.notes === 'string' ? JSON.parse(nrow.notes || '[]') : nrow.notes || [];
              for (const [from, to] of recipe.patch.notes_replace) {
                const n = notes.find((x) => String(x.description || '').includes(from));
                if (n) {
                  n.description = n.description.replace(from, to);
                  applied++;
                }
              }
              await client.query('UPDATE recipes SET notes = $1 WHERE id = $2', [JSON.stringify(notes), target]);
            }
            console.log(`Seed ${file}: ${applied} changes in recipe ${target}`);
          }
          await client.query(
            `INSERT INTO ojakh_seed_log (file, hash, recipe_id) VALUES ($1, $2, $3)
             ON CONFLICT (file) DO UPDATE SET hash = EXCLUDED.hash, recipe_id = EXCLUDED.recipe_id`,
            [file, hash, row ? target : null]
          );
          await client.query('COMMIT');
          continue;
        }
        const ok = await stepsPatchApplies(client, target, recipe.patch);
        if (ok) {
          await client.query('UPDATE recipes SET steps = $1 WHERE id = $2', [JSON.stringify(recipe.steps || []), target]);
          console.log(`Seed ${file}: rewrote steps of recipe ${target}`);
        } else {
          console.log(`Seed ${file}: recipe ${target} changed in the app; steps left as they are`);
        }
        await client.query(
          `INSERT INTO ojakh_seed_log (file, hash, recipe_id) VALUES ($1, $2, $3)
           ON CONFLICT (file) DO UPDATE SET hash = EXCLUDED.hash, recipe_id = EXCLUDED.recipe_id`,
          [file, hash, ok ? target : null]
        );
        await client.query('COMMIT');
        continue;
      }

      let recipeId = null;
      if (log) {
        const found = await client.query('SELECT id FROM recipes WHERE id = $1', [log.recipe_id]);
        recipeId = found.rows[0]?.id ?? null;
      } else {
        const found = await client.query('SELECT id FROM recipes WHERE title = $1 ORDER BY id LIMIT 1', [recipe.title]);
        recipeId = found.rows[0]?.id ?? null;
      }

      if (recipeId) {
        await client.query(
          'UPDATE recipes SET title = $1, category = $2, steps = $3, cover_image_url = COALESCE($4, cover_image_url), notes = $6, categories = $7 WHERE id = $5',
          [recipe.title, cleanCategories(recipe.categories, recipe.category)[0] || null, JSON.stringify(recipe.steps || []), recipe.cover_image_url || null, recipeId, JSON.stringify(cleanNotes(recipe.notes) || []), cleanCategories(recipe.categories, recipe.category)]
        );
        await replaceIngredients(client, recipeId, recipe.ingredients);
        console.log(`Seed ${file}: updated recipe ${recipeId}`);
      } else if (!log) {
        recipeId = await insertRecipe(client, recipe);
        console.log(`Seed ${file}: added recipe ${recipeId}`);
      } // else: it was deleted in the app; leave it deleted.

      await client.query(
        `INSERT INTO ojakh_seed_log (file, hash, recipe_id) VALUES ($1, $2, $3)
         ON CONFLICT (file) DO UPDATE SET hash = EXCLUDED.hash, recipe_id = EXCLUDED.recipe_id`,
        [file, hash, recipeId ?? log?.recipe_id ?? null]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(`Seeding ${file} failed:`, err.message);
    } finally {
      client.release();
    }
  }
}

app.use('/ojakh', async (req, res, next) => {
  if (!seedDone) seedDone = seedRecipes().catch((err) => console.error('Seeding failed:', err.message));
  await seedDone;
  next();
});

// --- CREATE A NEW RECIPE ---
app.post('/ojakh/recipes', async (req, res) => {
  const client = await ojakhPool.connect();

  try {
    await client.query('BEGIN');
    const recipeId = await insertRecipe(client, req.body);
    const { title } = req.body;
    await client.query('COMMIT');
    res.status(201).json({ id: recipeId, title });

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error in transaction, rolled back.', err.stack);
    res.status(500).send('Server error during recipe creation.');
  } finally {
    client.release();
  }
});


// --- READ ALL RECIPES (List View) ---
app.get('/ojakh/recipes', async (req, res) => {
  try {
    const allRecipes = await ojakhPool.query("SELECT id, title, category, categories, cover_image_url, cover_position FROM recipes ORDER BY created_at DESC");
    res.json(allRecipes.rows);
  } catch (err) {
    console.error(err.message);
    res.status(500).send("Server Error");
  }
});

// --- READ A SINGLE RECIPE (Detail View) ---
app.get('/ojakh/recipes/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    const recipeResult = await ojakhPool.query("SELECT * FROM recipes WHERE id = $1", [id]);
    if (recipeResult.rows.length === 0) {
      return res.status(404).send("Recipe not found.");
    }
    const recipe = recipeResult.rows[0];

    const ingredientsQuery = `
      SELECT i.name, ri.amount 
      FROM ingredients i 
      JOIN recipe_ingredients ri ON i.id = ri.ingredient_id 
      WHERE ri.recipe_id = $1
      ORDER BY ri.position NULLS LAST, ri.ctid
    `;
    const ingredientsResult = await ojakhPool.query(ingredientsQuery, [id]);
    
    recipe.ingredients = ingredientsResult.rows;
    res.json(recipe);

  } catch (err) {
    console.error(err.message);
    res.status(500).send("Server Error");
  }
});


// --- UPDATE AN EXISTING RECIPE ---
app.put('/ojakh/recipes/:id', async (req, res) => {
  const { id } = req.params;
  const { title, category, categories, cover_image_url, cover_position, ingredients, steps, notes } = req.body;
  const tags = cleanCategories(categories, category);
  const client = await ojakhPool.connect();

  try {
    await client.query('BEGIN');

    // notes left out (older app) keeps the existing notes.
    const cleaned = cleanNotes(notes);
    // cover_position left out (older app) keeps the saved one; null clears it.
    const position = cleanPosition(cover_position);
    const recipeQuery = `UPDATE recipes SET title = $1, category = $2, cover_image_url = $3, steps = $4,
      notes = COALESCE($6::jsonb, notes), categories = $7,
      cover_position = CASE WHEN $8::boolean THEN $9::jsonb ELSE cover_position END
      WHERE id = $5`;
    await client.query(recipeQuery, [title, tags[0] || null, cover_image_url, JSON.stringify(steps), id, cleaned ? JSON.stringify(cleaned) : null, tags, cover_position !== undefined, position ? JSON.stringify(position) : null]);

    await client.query('DELETE FROM recipe_ingredients WHERE recipe_id = $1', [id]);
    
    for (const [position, ing] of ingredients.entries()) {
      if (ing.name) {
        const ingQuery = 'INSERT INTO ingredients (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id';
        const ingResult = await client.query(ingQuery, [ing.name.toLowerCase()]);
        const ingredientId = ingResult.rows[0].id;

        const recipeIngQuery = 'INSERT INTO recipe_ingredients (recipe_id, ingredient_id, amount, position) VALUES ($1, $2, $3, $4)';
        await client.query(recipeIngQuery, [id, ingredientId, ing.amount, position]);
      }
    }

    await client.query('COMMIT');
    res.status(200).json({ id, title });

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error in transaction, rolled back.', err.stack);
    res.status(500).send('Server error during recipe update.');
  } finally {
    client.release();
  }
});


// --- DELETE A RECIPE ---
app.delete('/ojakh/recipes/:id', async (req, res) => {
  const { id } = req.params;
  const client = await ojakhPool.connect();
  try {
    await client.query('BEGIN');
    // Remove the recipe's ingredient links first, so the delete works even if
    // the foreign key has no ON DELETE CASCADE.
    await client.query("DELETE FROM recipe_ingredients WHERE recipe_id = $1", [id]);
    const deleteOp = await client.query("DELETE FROM recipes WHERE id = $1 RETURNING title", [id]);
    if (deleteOp.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: "Recipe not found." });
    }
    await client.query('COMMIT');
    res.json({ message: `Recipe '${deleteOp.rows[0].title}' deleted successfully` });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error deleting recipe:', err.message);
    res.status(500).json({ error: "Server error while deleting the recipe." });
  } finally {
    client.release();
  }
});


// --- GET ALL UNIQUE INGREDIENTS ---
app.get('/ojakh/ingredients', async (req, res) => {
  try {
    // Only ingredients that at least one recipe still uses, so ingredients of
    // deleted recipes don't linger in the pantry.
    const result = await ojakhPool.query(
      `SELECT i.name FROM ingredients i
       WHERE EXISTS (
         SELECT 1 FROM recipe_ingredients ri
         JOIN recipes r ON r.id = ri.recipe_id
         WHERE ri.ingredient_id = i.id
       )
       ORDER BY i.name ASC`
    );
    res.json(result.rows.map(row => row.name));
  } catch (err) {
    console.error(err.message);
    res.status(500).send("Server Error");
  }
});

// --- FIND RECIPES BY INGREDIENTS (Smart Search) ---
app.post('/ojakh/recipes/find-by-ingredients', async (req, res) => {
  try {
    const { myIngredients } = req.body;
    if (!myIngredients || myIngredients.length === 0) {
      return res.json([]);
    }
    const query = `
      SELECT
        r.id,
        r.title,
        r.category,
        r.categories,
        r.cover_image_url,
        r.cover_position,
        COUNT(i.id) AS match_count
      FROM recipes r
      JOIN recipe_ingredients ri ON r.id = ri.recipe_id
      JOIN ingredients i ON ri.ingredient_id = i.id
      WHERE i.name = ANY($1::text[])
      GROUP BY r.id
      ORDER BY match_count DESC, r.title ASC;
    `;

    const recipesResult = await ojakhPool.query(query, [myIngredients]);
    res.json(recipesResult.rows);

  } catch (err) {
    console.error(err.message);
    res.status(500).send("Server Error");
  }
});

app.get('/ojakh/categories', async (req, res) => {
  try {
    // Every tag used by at least one recipe, once.
    const categoryResult = await ojakhPool.query(
      "SELECT DISTINCT unnest(categories) AS category FROM recipes ORDER BY category ASC"
    );
    // The result is an array of objects, so we map it to a simple array of strings
    const categories = categoryResult.rows.map(row => row.category);
    res.json(categories);
  } catch (err) {
    console.error(err.message);
    res.status(500).send("Server Error");
  }
});

// --- UPLOAD AN IMAGE ---
app.post('/ojakh/upload', async (req, res) => {
  const { filename, body } = req.body;

  if (!body || !filename) {
    return res.status(400).send('Missing filename or image body.');
  }

  try {
    const base64Data = body.split(';base64,').pop();

    // Upload the file to Vercel Blob
    const blob = await put(filename, Buffer.from(base64Data, 'base64'), {
      access: 'public', // Make the file publicly accessible
    });

    res.status(200).json(blob);

  } catch (err) {
    console.error('Error uploading to Vercel Blob:', err);
    res.status(500).send('Server error during file upload.');
  }
});

// --- NVAG ---

// GET: Fetch all chords from the database
app.get('/nvag/chords', async (req, res) => {
  try {
    const allChords = await nvagPool.query("SELECT * FROM chords ORDER BY name ASC");
    
    res.status(200).json(allChords.rows);

  } catch (err) {
    console.error("Error fetching chords:", err.message);
    res.status(500).send("Server Error");
  }
});

// --- PARZBAN --- (teachers and lessons of the Պարզբան site; see parzban.js)
app.use('/parzban', require('./parzban'));

// --- HARTSAKHAGH --- (accounts, quizzes and live games of the Հարցախաղ site; see hartsakhagh.js)
app.use('/hartsakhagh', require('./hartsakhagh'));

module.exports = app;

if (require.main === module) {
  const port = process.env.PORT || 3001; // Use port 3001 for local dev
  app.listen(port, () => {
    console.log(`🚀 Server running locally on http://localhost:${port}`);
  });
}