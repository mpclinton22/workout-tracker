// Cloudflare Worker: sign-in check (Cloudflare Access), data sync (D1),
// and AI workout generation (Claude). Everything else is served as static files.
import Anthropic from '@anthropic-ai/sdk';
import { createRemoteJWKSet, jwtVerify } from 'jose';

// Models the app may choose for generation, with per-million-token prices (USD)
// used to report each generation's cost. Haiku has no server-side refusal fallback.
const MODELS = {
  'claude-opus-5-5': { label: 'Opus 5.5', input: 4, output: 20, fallback: true },
  'claude-sonnet-5-5': { label: 'Sonnet 5.5', input: 2, output: 10, fallback: true },
  'claude-haiku-5-5': { label: 'Haiku 5.5', input: 0.1, output: 0.5, fallback: false },
};
const EFFORTS = ['low', 'medium', 'high'];
const KINDS = new Set(['session', 'template', 'exercise', 'settings']);
const MAX_CHANGES = 100;
const MAX_RECORD_BYTES = 200_000;
const PULL_LIMIT = 200;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      const user = await authenticate(request, env, url);
      switch (`${request.method} ${url.pathname}`) {
        case 'GET /api/me': return json({ email: user });
        case 'GET /api/login': return Response.redirect(`${url.origin}/`, 302);
        case 'POST /api/sync': return json(await sync(env, user, await request.json()));
        case 'POST /api/generate': return json(await generate(env, user, await request.json()));
        case 'GET /api/shared': return json(await sharedTemplates(env, user));
        default: return json({ error: 'Not found' }, 404);
      }
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: 'Something went wrong on the server.' }, 500);
    }
  },
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

// ---------- Auth ----------
// Cloudflare Access signs every request it lets through with a JWT. Verify it
// here too, so the Worker stays locked even if Access is misconfigured.

let jwks;
async function authenticate(request, env, url) {
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (local && env.DEV_USER) return env.DEV_USER.toLowerCase();

  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) throw new HttpError(500, 'Sign-in is not set up on the server yet.');
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token) throw new HttpError(401, 'Not signed in.');
  let email;
  const issuer = `https://${env.ACCESS_TEAM_DOMAIN.replace(/^https?:\/\//, '').replace(/\/$/, '')}`;
  jwks ??= createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer, audience: env.ACCESS_AUD });
    if (!payload.email) throw new Error('no email');
    email = String(payload.email).toLowerCase();
  } catch {
    throw new HttpError(401, 'Sign-in expired. Sign in again.');
  }
  // Second lock behind the Access policy: a comma-separated secret.
  const allowed = String(env.ALLOWED_EMAILS || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  if (!allowed.length) throw new HttpError(500, 'Allowed users are not set up on the server yet.');
  if (!allowed.includes(email)) throw new HttpError(403, `${email} isn't allowed to use this app.`);
  return email;
}

// ---------- Sync ----------
// Client sends records changed since its last sync; newest edit (updatedAt) wins.
// Server returns everything with a higher seq than the client has seen.

async function sync(env, user, body) {
  const since = Number.isInteger(body?.since) ? body.since : 0;
  const changes = Array.isArray(body?.changes) ? body.changes : [];
  if (changes.length > MAX_CHANGES) throw new HttpError(413, 'Too many changes in one request.');
  for (const c of changes) {
    if (!KINDS.has(c?.kind) || typeof c.id !== 'string' || !c.id || c.id.length > 200
      || !Number.isFinite(c.updatedAt) || (c.data != null && typeof c.data !== 'string')
      || (c.data?.length ?? 0) > MAX_RECORD_BYTES) {
      throw new HttpError(400, 'Invalid change.');
    }
  }

  const db = env.DB;
  let seq;
  const rejected = [];
  if (changes.length) {
    // Reserve a block of seq numbers for this push.
    const row = await db.prepare(
      'INSERT INTO counters (user, seq) VALUES (?1, ?2) ON CONFLICT(user) DO UPDATE SET seq = seq + ?2 RETURNING seq',
    ).bind(user, changes.length).first();
    seq = row.seq;
    const base = seq - changes.length;
    const payload = JSON.stringify(changes.map((c) => ({
      kind: c.kind, id: c.id, data: c.deleted ? null : c.data, t: Math.round(c.updatedAt), d: c.deleted ? 1 : 0,
    })));
    await db.prepare(`
      INSERT INTO records (user, kind, id, data, updated_at, deleted, seq)
      SELECT ?1, json_extract(value, '$.kind'), json_extract(value, '$.id'), json_extract(value, '$.data'),
             json_extract(value, '$.t'), json_extract(value, '$.d'), ?2 + key + 1
      FROM json_each(?3) WHERE true
      ON CONFLICT(user, kind, id) DO UPDATE SET
        data = excluded.data, updated_at = excluded.updated_at, deleted = excluded.deleted, seq = excluded.seq
      WHERE excluded.updated_at >= records.updated_at`,
    ).bind(user, base, payload).run();

    // Changes that lost to a newer server copy: send the server copy back.
    const keys = JSON.stringify(changes.map((c) => ({ kind: c.kind, id: c.id, t: Math.round(c.updatedAt) })));
    const { results } = await db.prepare(`
      SELECT r.kind, r.id, r.data, r.updated_at, r.deleted, r.seq FROM records r
      JOIN json_each(?2) j ON r.kind = json_extract(j.value, '$.kind') AND r.id = json_extract(j.value, '$.id')
      WHERE r.user = ?1 AND r.updated_at > json_extract(j.value, '$.t')`,
    ).bind(user, keys).all();
    rejected.push(...results);
  } else {
    seq = (await db.prepare('SELECT seq FROM counters WHERE user = ?').bind(user).first())?.seq ?? 0;
  }

  const { results: pulled } = await db.prepare(
    'SELECT kind, id, data, updated_at, deleted, seq FROM records WHERE user = ? AND seq > ? ORDER BY seq LIMIT ?',
  ).bind(user, since, PULL_LIMIT).all();
  const more = pulled.length === PULL_LIMIT;
  const seen = new Set(pulled.map((r) => `${r.kind}:${r.id}`));
  const out = [...pulled, ...rejected.filter((r) => !seen.has(`${r.kind}:${r.id}`))];

  return {
    seq: more ? pulled[pulled.length - 1].seq : Math.max(seq, ...pulled.map((r) => r.seq)),
    more,
    changes: out.map((r) => ({ kind: r.kind, id: r.id, data: r.data, updatedAt: r.updated_at, deleted: !!r.deleted })),
  };
}

// ---------- Shared templates ----------
// Templates marked public by any signed-in user. Weights are stripped; custom
// exercises they use are included so the importer can add them.

async function sharedTemplates(env, user) {
  const { results } = await env.DB.prepare(`
    SELECT user, id, data, updated_at FROM records
    WHERE kind = 'template' AND deleted = 0 AND json_extract(data, '$.public') = 1
    ORDER BY updated_at DESC LIMIT 200`).all();

  const templates = [];
  const wanted = [];
  for (const r of results) {
    let t;
    try { t = JSON.parse(r.data); } catch { continue; }
    const blocks = (t.blocks || []).map((b) => ({
      rest: b.rest ?? null,
      entries: (b.entries || []).map((e) => ({ exerciseId: e.exerciseId, style: e.style || 'straight', sets: e.sets, reps: e.reps })),
    }));
    const custom = [...new Set(blocks.flatMap((b) => b.entries.map((e) => e.exerciseId)).filter((id) => String(id).startsWith('custom-')))];
    custom.forEach((id) => wanted.push({ user: r.user, id }));
    templates.push({
      id: r.id, owner: r.user.split('@')[0], mine: r.user === user, ownerKey: r.user,
      name: t.name, rest: t.rest, blocks, custom, updatedAt: r.updated_at,
    });
  }

  const exercises = new Map();
  if (wanted.length) {
    const { results: ex } = await env.DB.prepare(`
      SELECT r.user, r.id, r.data FROM records r
      JOIN json_each(?1) j ON r.user = json_extract(j.value, '$.user') AND r.id = json_extract(j.value, '$.id')
      WHERE r.kind = 'exercise' AND r.deleted = 0`).bind(JSON.stringify(wanted)).all();
    for (const e of ex) {
      try {
        const { name, muscle, equipment, pattern, unit } = JSON.parse(e.data);
        exercises.set(`${e.user}|${e.id}`, { id: e.id, custom: true, name, muscle, equipment, pattern: pattern ?? null, unit: unit || 'reps' });
      } catch { /* skip bad record */ }
    }
  }

  return {
    templates: templates.map(({ custom, ownerKey, ...t }) => ({
      ...t,
      customExercises: custom.map((id) => exercises.get(`${ownerKey}|${id}`)).filter(Boolean),
    })),
  };
}

// ---------- AI workout generation ----------

// Our own time estimate, so the number shown is consistent: 5 min warm-up, then per
// block (rounds x (45 s per exercise + rest)), plus cardio minutes found in its text.
function estimateMinutes(blocks, workoutRest, cardio) {
  let sec = 5 * 60;
  for (const b of blocks) {
    const rounds = Math.max(...b.entries.map((e) => e.sets));
    sec += rounds * (45 * b.entries.length + (b.rest ?? workoutRest));
  }
  const cardioMin = [...String(cardio || '').matchAll(/(\d+)\s*(?:-|to)?\s*(?:\d+\s*)?min/gi)].reduce((t, m) => t + Number(m[1]), 0);
  return Math.round(sec / 60 + Math.min(cardioMin, 180));
}

// Revising an existing plan: keep locked exercises, replace or change the rest.
function revisionText(body, known) {
  const prev = body?.previous;
  if (!prev || !Array.isArray(prev.blocks)) return { text: '', locked: [] };
  const lockedIds = new Set((Array.isArray(body.locked) ? body.locked : []).filter((id) => known.has(id)));
  const change = String(body.change ?? '').trim().slice(0, 500);
  const locked = [];
  const lines = prev.blocks.slice(0, 30).map((b, bi) => {
    const entries = (Array.isArray(b?.entries) ? b.entries : []).slice(0, 10).filter((e) => known.has(e?.exerciseId));
    entries.forEach((e) => {
      if (lockedIds.has(e.exerciseId)) {
        locked.push({ block: bi, entry: { exerciseId: e.exerciseId, style: ['straight', 'pyramid', 'drop'].includes(e.style) ? e.style : 'straight', sets: clamp(e.sets, 1, 10, 3), reps: clamp(e.reps, 1, 300, 10) } });
      }
    });
    if (!entries.length) return null;
    const parts = entries.map((e) => `${e.exerciseId} ${clamp(e.sets, 1, 10, 3)}x${clamp(e.reps, 1, 300, 10)}${lockedIds.has(e.exerciseId) ? ' [LOCKED]' : ''}`);
    return `Block ${bi + 1}${entries.length > 1 ? ' (superset)' : ''}: ${parts.join(' + ')}${b?.rest ? `, rest ${clamp(b.rest, 0, 600, 0)}s` : ''}`;
  }).filter(Boolean);
  const cardio = str(prev.cardio, 300);

  const how = change
    ? `Make this change: "${str(change, 500)}". Keep everything else as close to the current plan as possible.`
    : 'Replace every exercise that is not LOCKED with a different, suitable alternative that is not already in the current plan. Keep the overall structure (number of blocks, supersets, sets and reps) unless the time limit requires otherwise.';
  return {
    locked,
    text: `

This is a revision of the plan below.
${lines.join('\n')}
Cardio: ${cardio || 'none'}

${how}
Exercises marked LOCKED must stay in the plan exactly as they are (same id, sets and reps), in the same order relative to each other. Keep the cardio unless the change asks otherwise. The result must still satisfy the original request and its time limit.`,
  };
}

const SYSTEM = `You plan strength workouts for a workout-logging app. The user describes what they want in plain English; you return a plan as JSON.

Rules:
- Use only exercises from the catalog, referenced by their exact id. Never invent exercises.
- Respect every constraint the user gives: muscle groups, equipment, time limit, cardio, injuries or exercises to avoid.
- If the user gives no time limit, aim for about 45-60 minutes. If they do, the whole session (warm-up, lifting and cardio) must fit inside it.
- Estimate time like this: about 5 minutes of warm-up, then each working set takes about 45 seconds plus its rest. In a superset block, the exercises in a round are done back to back and rest is taken once per round. Add the cardio minutes.
- Prefer exercises the user has logged before (the "logged" count) when they fit, and avoid muscles the user trained in the last 48 hours unless they ask for them.
- Order compound movements before isolation work. Use 3-4 sets per exercise. Use 6-10 reps for heavy compounds and 10-15 for isolation work. For exercises measured in seconds, "reps" is the hold time in seconds.
- Use supersets (several entries in one block) to save time when the time limit is tight, pairing non-competing muscles (for example biceps with triceps). Single exercises are a block with one entry.
- "rest" on the workout is the default rest in seconds between sets (typically 60-120). A block's "rest" overrides it; use 0 to keep the default.
- Never shorten rest to make a plan fit the time limit: keep at least 60 seconds (90-180 for heavy compound lifts) unless the user explicitly asks for short rest, a circuit or HIIT. To save time, use fewer sets, fewer exercises, or supersets instead. If what the user asked for can't fit with realistic rest, keep the rest realistic and say in "notes" that it runs a few minutes over, or which piece you left out.
- Use style "straight" unless the user asks for pyramid or drop sets.
- "cardio" is a short plan for any cardio the user asked for (type, duration, intensity), or an empty string.
- "name" is a short workout title such as "Chest & Triceps (Dumbbell)".
- "notes" is one or two sentences explaining the plan and how it fits the time limit.`;

function planSchema(ids) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'rest', 'estimatedMinutes', 'blocks', 'cardio', 'notes'],
    properties: {
      name: { type: 'string' },
      rest: { type: 'integer' },
      estimatedMinutes: { type: 'integer' },
      blocks: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['rest', 'entries'],
          properties: {
            rest: { type: 'integer' },
            entries: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['exerciseId', 'style', 'sets', 'reps'],
                properties: {
                  exerciseId: { type: 'string', enum: ids },
                  style: { type: 'string', enum: ['straight', 'pyramid', 'drop'] },
                  sets: { type: 'integer' },
                  reps: { type: 'integer' },
                },
              },
            },
          },
        },
      },
      cardio: { type: 'string' },
      notes: { type: 'string' },
    },
  };
}

const clamp = (v, lo, hi, dflt) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : dflt);
const str = (v, max) => String(v ?? '').replace(/[\r\n|]+/g, ' ').slice(0, max);

async function generate(env, user, body) {
  const request = String(body?.request ?? '').trim();
  if (!request) throw new HttpError(400, 'Describe the workout you want.');
  if (request.length > 1000) throw new HttpError(400, 'Keep the request under 1,000 characters.');
  const catalog = (Array.isArray(body?.exercises) ? body.exercises : []).slice(0, 800)
    .filter((e) => typeof e?.id === 'string' && e.id && e.id.length <= 200);
  if (!catalog.length) throw new HttpError(400, 'No exercises sent.');
  const recent = (Array.isArray(body?.recent) ? body.recent : []).slice(0, 14);
  const defaultRest = clamp(body?.defaultRest, 15, 600, 90);

  if (!env.ANTHROPIC_API_KEY) throw new HttpError(500, 'The Claude API key is not set on the server yet.');

  // Daily limit per person.
  const limit = Number(env.DAILY_GENERATIONS) || 10;
  const day = new Date().toISOString().slice(0, 10);
  const { count } = await env.DB.prepare(
    'INSERT INTO usage (user, day, count) VALUES (?1, ?2, 1) ON CONFLICT(user, day) DO UPDATE SET count = count + 1 RETURNING count',
  ).bind(user, day).first();
  if (count > limit) throw new HttpError(429, `You've used all ${limit} generations for today. Try again tomorrow.`);

  const catalogText = catalog
    .map((e) => [str(e.id, 200), str(e.name, 80), str(e.muscle, 30), str(e.equipment, 30), e.unit === 'sec' ? 'seconds' : 'reps', `logged ${clamp(e.logged, 0, 9999, 0)}`].join(' | '))
    .join('\n');
  const recentText = recent.length
    ? recent.map((r) => `${str(r.date, 20)}: ${str(r.muscles, 200) || 'cardio only'}`).join('\n')
    : 'No workouts in the last week.';

  const revision = revisionText(body, new Set(catalog.map((e) => e.id)));

  const model = MODELS[body?.model] ? body.model : (MODELS[env.CLAUDE_MODEL] ? env.CLAUDE_MODEL : 'claude-opus-5-5');
  const effort = EFFORTS.includes(body?.effort) ? body.effort : (EFFORTS.includes(env.CLAUDE_EFFORT) ? env.CLAUDE_EFFORT : 'medium');
  const started = Date.now();
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  let response;
  try {
    response = await client.beta.messages.create({
      model,
      max_tokens: 16000,
      ...(MODELS[model].fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
      system: SYSTEM,
      output_config: { effort, format: { type: 'json_schema', schema: planSchema([...new Set(catalog.map((e) => e.id))]) } },
      messages: [{
        role: 'user',
        content: `Exercise catalog (id | name | muscle | equipment | measured in | times logged):\n${catalogText}\n\nRecent workouts (date: muscles):\n${recentText}\n\nThe user's default rest is ${defaultRest} seconds.\n\nRequest: ${request}${revision.text}`,
      }],
    });
  } catch (err) {
    if (err instanceof Anthropic.APIError) {
      console.error('Claude API error', err.status, err.message);
      if (err.status === 401) throw new HttpError(502, 'The server\'s Claude API key was rejected.');
      if (err.status === 429 || err.status === 529) throw new HttpError(503, 'Claude is busy right now. Try again in a minute.');
      if (err.status === 400 && /credit|billing/i.test(err.message)) throw new HttpError(502, 'The Claude account is out of credit.');
      throw new HttpError(502, 'Claude couldn\'t generate a workout. Try again.');
    }
    throw err;
  }

  if (response.stop_reason === 'refusal') throw new HttpError(422, 'Claude declined that request. Try rewording it.');
  if (response.stop_reason === 'max_tokens') throw new HttpError(502, 'The plan came back incomplete. Try again.');
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  let plan;
  try { plan = JSON.parse(text); } catch { throw new HttpError(502, 'Claude returned an unreadable plan. Try again.'); }

  // Short rest only when the user asked for it (circuit, HIIT, "short rest"...).
  const askedShortRest = /\b(short(er)?|less|minimal|little|quick|brief)\s+rest\b|\b\d+\s*(s|sec|secs|seconds)\s+(of\s+)?rest\b|\brest\s+(of\s+|for\s+)?\d+\s*(s|sec|secs|seconds)\b|\b(circuit|hiit|metcon|emom|amrap|tabata)\b/i.test(`${request} ${body?.change ?? ''}`);
  const minRest = askedShortRest ? 15 : 60;
  const workoutRest = Math.max(minRest, clamp(plan.rest, 15, 600, defaultRest));
  const known = new Set(catalog.map((e) => e.id));
  const blocks = (plan.blocks || [])
    .map((b) => ({
      rest: clamp(b.rest, 0, 600, 0) ? Math.max(minRest, clamp(b.rest, 0, 600, 0)) : null,
      entries: (b.entries || []).filter((e) => known.has(e.exerciseId)).map((e) => ({
        exerciseId: e.exerciseId,
        style: ['straight', 'pyramid', 'drop'].includes(e.style) ? e.style : 'straight',
        sets: clamp(e.sets, 1, 10, 3),
        reps: clamp(e.reps, 1, 300, 10),
      })),
    }))
    .filter((b) => b.entries.length);
  // Locked exercises must survive a revision; put back any the model dropped.
  for (const lock of revision.locked) {
    if (!blocks.some((b) => b.entries.some((e) => e.exerciseId === lock.entry.exerciseId))) {
      blocks.splice(Math.min(lock.block, blocks.length), 0, { rest: null, entries: [lock.entry] });
    }
  }
  if (!blocks.length && !plan.cardio) throw new HttpError(502, 'Claude returned an empty plan. Try again.');

  return {
    plan: {
      name: str(plan.name, 80) || 'Generated workout',
      rest: workoutRest,
      estimatedMinutes: estimateMinutes(blocks, workoutRest, plan.cardio),
      blocks,
      cardio: String(plan.cardio ?? '').slice(0, 500),
      notes: String(plan.notes ?? '').slice(0, 1000),
    },
    remaining: Math.max(0, limit - count),
    stats: {
      model: MODELS[model].label,
      servedBy: response.model,
      effort,
      seconds: Math.round((Date.now() - started) / 1000),
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      // Priced at the requested model's rates; a rare refusal fallback may bill differently.
      costUsd: (response.usage.input_tokens * MODELS[model].input + response.usage.output_tokens * MODELS[model].output) / 1e6,
    },
  };
}
