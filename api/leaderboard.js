// Global leaderboard API (Vercel Function, Web-standard handlers).
//
//   GET  /api/leaderboard?world=sky           -> { entries: [{ name, score, place }] }
//   GET  /api/leaderboard?start=1&world=sky   -> { token }   (call when a race starts)
//   POST /api/leaderboard { world, name, score, place, token }
//                                             -> { rank, entries }
//
// Scores live in a Neon Postgres table, reached over Neon's serverless HTTP
// driver. Needs DATABASE_URL (set by the Vercel Neon integration). Tables are
// created on first use.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { neon } from '@neondatabase/serverless';

const WORLDS = ['sky', 'country', 'snow', 'circuit'];
const TOP = 5; // rows returned to the game
const KEEP = 200; // rows kept per world
const NAME_LENGTH = 10;
const MAX_RUN_SECONDS = 6 * 60 * 60;
const POSTS_PER_MINUTE = 12;
// Upper bound on how fast points can be earned (flat-out nitro in 1st place
// plus a pickup every second is ~1,300/s). Scores must fit the real time
// elapsed since the race token was issued.
const MAX_POINTS_PER_SECOND = 1300;
const SCORE_HEAD_START = 400;
const BLOCKED_NAMES = /FUCK|SHIT|CUNT|NIGG|FAG|RAPE|NAZI|BITCH|PENIS|VAGIN/;

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });

function config() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  return url ? { url, sql: neon(url) } : null;
}

let schemaReady;
/** Create tables once per instance. `guards` holds rate-limit counters and used race tokens. */
function ensureSchema({ sql }) {
  schemaReady ??= sql.transaction([
    sql`CREATE TABLE IF NOT EXISTS scores (
      id bigserial PRIMARY KEY, world text NOT NULL, name text NOT NULL,
      place smallint NOT NULL, score integer NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
    sql`CREATE INDEX IF NOT EXISTS scores_world_score ON scores (world, score DESC, id)`,
    sql`CREATE TABLE IF NOT EXISTS guards (key text PRIMARY KEY, n integer NOT NULL DEFAULT 1, expires_at timestamptz NOT NULL)`,
  ]).catch((e) => { schemaReady = undefined; throw e; });
  return schemaReady;
}

const topScores = ({ sql }, world) =>
  sql`SELECT name, score, place FROM scores WHERE world = ${world} ORDER BY score DESC, id LIMIT ${TOP}`.then((rows) =>
    rows.map((r) => ({ name: r.name, score: r.score, place: r.place })),
  );

function cleanName(name) {
  const cleaned = String(name ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9 _-]/g, '')
    .trim()
    .slice(0, NAME_LENGTH);
  return !cleaned || BLOCKED_NAMES.test(cleaned.replace(/[^A-Z]/g, '')) ? 'RACER' : cleaned;
}

// Race tokens: "<issued ms>.<world>.<hmac>". Signed with a key derived from
// the database credential, so no extra secret has to be configured.
const sign = (cfg, payload) =>
  createHmac('sha256', `synthwave-racer-3d:${cfg.url}`).update(payload).digest('hex').slice(0, 40);

function issueToken(cfg, world) {
  const payload = `${Date.now()}.${world}`;
  return `${payload}.${sign(cfg, payload)}`;
}

/** @returns {number | null} seconds since the token was issued, or null if invalid */
function tokenAge(cfg, token, world) {
  const [issued, tokenWorld, mac] = String(token ?? '').split('.');
  if (!issued || tokenWorld !== world || !mac) return null;
  const expected = Buffer.from(sign(cfg, `${issued}.${tokenWorld}`));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const age = (Date.now() - Number(issued)) / 1000;
  return Number.isFinite(age) && age >= 0 && age <= MAX_RUN_SECONDS ? age : null;
}

export async function GET(request) {
  const cfg = config();
  if (!cfg) return json({ error: 'not_configured' }, 503);
  const params = new URL(request.url).searchParams;
  const world = params.get('world');
  if (!WORLDS.includes(world)) return json({ error: 'unknown_world' }, 400);

  if (params.has('start')) return json({ token: issueToken(cfg, world) });

  try {
    await ensureSchema(cfg);
    // Let the CDN absorb repeat reads for a few seconds.
    return json({ entries: await topScores(cfg, world) }, 200, { 'Cache-Control': 'public, s-maxage=5, stale-while-revalidate=30' });
  } catch {
    return json({ error: 'unavailable' }, 502);
  }
}

export async function POST(request) {
  const cfg = config();
  if (!cfg) return json({ error: 'not_configured' }, 503);

  let body;
  try {
    const text = await request.text();
    if (text.length > 600) return json({ error: 'too_large' }, 413);
    body = JSON.parse(text);
  } catch {
    return json({ error: 'bad_json' }, 400);
  }

  const world = body?.world;
  const score = Math.floor(Number(body?.score));
  const place = Math.floor(Number(body?.place));
  if (!WORLDS.includes(world)) return json({ error: 'unknown_world' }, 400);
  if (!Number.isFinite(score) || score <= 0) return json({ error: 'bad_score' }, 400);
  if (![1, 2, 3, 4].includes(place)) return json({ error: 'bad_place' }, 400);

  const age = tokenAge(cfg, body.token, world);
  if (age === null) return json({ error: 'bad_token' }, 403);
  if (score > SCORE_HEAD_START + age * MAX_POINTS_PER_SECOND) return json({ error: 'implausible_score' }, 422);

  const ip = (request.headers.get('x-forwarded-for') || 'unknown').split(',')[0].trim();
  const rateKey = `rl:${ip}:${Math.floor(Date.now() / 60000)}`;
  const usedKey = `used:${String(body.token).split('.').pop()}`;
  const { sql } = cfg;

  try {
    await ensureSchema(cfg);
    // Rate limit and single-use check first; only then write the score.
    const [[{ n }], used] = await sql.transaction([
      sql`INSERT INTO guards (key, expires_at) VALUES (${rateKey}, now() + interval '90 seconds')
          ON CONFLICT (key) DO UPDATE SET n = guards.n + 1 RETURNING n`,
      sql`INSERT INTO guards (key, expires_at) VALUES (${usedKey}, now() + interval '6 hours')
          ON CONFLICT (key) DO NOTHING RETURNING key`,
    ]);
    if (n > POSTS_PER_MINUTE) return json({ error: 'rate_limited' }, 429);
    if (!used.length) return json({ error: 'token_used' }, 409);

    const [[{ rank }]] = await sql.transaction([
      sql`WITH ins AS (INSERT INTO scores (world, name, place, score) VALUES (${world}, ${cleanName(body.name)}, ${place}, ${score}) RETURNING id)
          SELECT (SELECT count(*) FROM scores WHERE world = ${world} AND score > ${score})::int + 1 AS rank`,
      sql`DELETE FROM scores WHERE world = ${world} AND id NOT IN
          (SELECT id FROM scores WHERE world = ${world} ORDER BY score DESC, id LIMIT ${KEEP})`,
      sql`DELETE FROM guards WHERE expires_at < now()`,
    ]);
    return json({ rank: rank > KEEP ? null : rank, entries: await topScores(cfg, world) });
  } catch {
    return json({ error: 'unavailable' }, 502);
  }
}
