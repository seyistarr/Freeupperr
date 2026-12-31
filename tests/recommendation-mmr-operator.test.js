import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

// G1 Layer A: exact MMR operator equivalence. Synthetic evidence only —
// never production equivalence. Client operator is extracted from the
// actual shipped file via VM (zero production-file change); server
// operator is the exact unapplied M1 migration applied only in PGlite.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');

function loadClientMmr() {
  const source = fs.readFileSync(path.join(root, 'index-algorithm-v6.js'), 'utf8');
  const marker = 'const api = Object.assign({}, base, {';
  assert.equal(source.split(marker).length, 2, 'extraction marker must be unique');
  const instrumented = source.replace(marker,
    'root.__g1MmrRank = mmrRank; root.__g1Similarity = similarity;\n  ' + marker);
  const window = { console };
  const context = vm.createContext({
    window, console, Date, Math, Set, Map, Object, Array, Number, String, Boolean, JSON
  });
  vm.runInContext(instrumented, context, { filename: 'index-algorithm-v6.js' });
  assert.equal(typeof window.__g1MmrRank, 'function');
  return window.__g1MmrRank;
}
const clientMmr = loadClientMmr();

const migration = fs.readFileSync(
  path.join(root, 'supabase/migrations/20261231120000_recommendation_home_mmr_shadow.sql'), 'utf8');
const db = new PGlite();
await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
await db.exec(migration);

let seq = 0;
function entry(overrides = {}) {
  seq += 1;
  return Object.assign({
    post_id: 'p' + seq, user_id: 'u' + seq, sound_id: null,
    media_type: 'video', score: 50, exploration: 0, topics: []
  }, overrides);
}
function toClient(entries) {
  return entries.map(e => ({
    post: { id: e.post_id, user_id: e.user_id ?? undefined,
            sound_id: e.sound_id ?? undefined, mediaType: e.media_type ?? undefined },
    score: e.score, components: { exploration: e.exploration ?? 0 },
    topics: e.topics || []
  }));
}
function toSql(entries) {
  return entries.map((e, i) => ({ ...e, ordinal: i }));
}
async function serverMmr(entries, options = {}) {
  const { rows } = await db.query(
    'SELECT public.rec_mmr_rank($1::jsonb, $2::jsonb) AS ids',
    [JSON.stringify(toSql(entries)), JSON.stringify(options)]);
  return rows[0].ids;
}
async function assertEquivalent(entries, options = {}, clientOptions = null) {
  const expected = Array.from(clientMmr(toClient(entries), clientOptions ?? {
    ...(options.mmr_lambda !== undefined ? { mmrLambda: options.mmr_lambda } : {}),
    ...(options.mmr_candidate_limit !== undefined
      ? { mmrCandidateLimit: options.mmr_candidate_limit } : {})
  }).map(e => e.post.id));
  const actual = await serverMmr(entries, options);
  assert.deepEqual(actual, expected);
  return expected;
}

test('hand fixtures: empty, single, same/different creator, unknown authors', async () => {
  await assertEquivalent([]);
  await assertEquivalent([entry()]);
  await assertEquivalent([entry({ user_id: 'a', score: 90 }),
                          entry({ user_id: 'a', score: 80 }),
                          entry({ user_id: 'b', score: 70 })]);
  await assertEquivalent(Array.from({ length: 6 }, (_, i) =>
    entry({ user_id: null, score: 90 - i * 5 })));
  await assertEquivalent(Array.from({ length: 6 }, (_, i) =>
    entry({ user_id: i % 2 ? null : 'a', score: 90 - i * 5 })));
});

test('hand fixtures: tied scores in multiple permutations (canonical ordinal)', async () => {
  const base = Array.from({ length: 12 }, (_, i) =>
    entry({ post_id: 'tie' + i, user_id: 'u' + (i % 3), score: 50,
            topics: [['music'], ['sports'], ['music', 'sports']][i % 3] }));
  await assertEquivalent(base);
  await assertEquivalent([...base].reverse());
  await assertEquivalent([...base.slice(5), ...base.slice(0, 5)]);
  // Near-tie float objectives must match exactly, no epsilon.
  await assertEquivalent([
    entry({ post_id: 'nt1', user_id: 'a', score: 50.0000000001 }),
    entry({ post_id: 'nt2', user_id: 'b', score: 50 }),
    entry({ post_id: 'nt3', user_id: 'a', score: 49.9999999999 })
  ]);
});

test('hand fixtures: dominant creator, adjacency, creator window', async () => {
  // 28-own concentration shape.
  await assertEquivalent([
    ...Array.from({ length: 28 }, (_, i) =>
      entry({ post_id: 'own' + i, user_id: 'own', score: 95 - i })),
    ...Array.from({ length: 20 }, (_, i) =>
      entry({ post_id: 'oth' + i, user_id: 'o' + i, score: 90 - i }))
  ]);
  // Dominant threshold exactly at / above / below others+1.
  for (const [dom, oth] of [[6, 5], [7, 5], [5, 5], [11, 10], [10, 10]]) {
    await assertEquivalent([
      ...Array.from({ length: dom }, (_, i) =>
        entry({ post_id: `d${dom}-${oth}-${i}`, user_id: 'dom', score: 90 - i })),
      ...Array.from({ length: oth }, (_, i) =>
        entry({ post_id: `x${dom}-${oth}-${i}`, user_id: 'x' + i, score: 85 - i }))
    ]);
  }
  // All same creator: adjacency unavoidable, window unavoidable.
  await assertEquivalent(Array.from({ length: 15 }, (_, i) =>
    entry({ post_id: 'same' + i, user_id: 'same', score: 90 - i })));
  // Two creators alternating pressure across window edge 9/10/11.
  await assertEquivalent(Array.from({ length: 24 }, (_, i) =>
    entry({ post_id: 'alt' + i, user_id: i % 3 === 2 ? 'c' : 'a', score: 95 - i })));
});

test('hand fixtures: similarity components and missing fields', async () => {
  const variants = [
    { topics: ['music', 'sports'] }, { topics: ['music'] },
    { topics: ['food'] }, { topics: [] }, { sound_id: 's1' },
    { media_type: 'photo' }, { media_type: null, sound_id: null, topics: [] },
    { user_id: 'a', topics: ['music', 'sports'], sound_id: 's1' }
  ];
  await assertEquivalent([
    entry({ post_id: 'seed', user_id: 'a', score: 100, topics: ['music', 'sports'], sound_id: 's1' }),
    ...variants.map((v, i) => entry({ post_id: 'v' + i, score: 90 - i, ...v }))
  ]);
});

test('hand fixtures: exploration slots, boundaries, precedence', async () => {
  const mk = (n, expl) => Array.from({ length: n }, (_, i) =>
    entry({ post_id: 'e' + i, user_id: 'u' + (i % 5), score: 90 - i,
            exploration: expl(i) }));
  await assertEquivalent(mk(40, i => (i % 4 === 0 ? 0.9 : 0.1)));
  await assertEquivalent(mk(40, () => 0.55));           // boundary qualifies
  await assertEquivalent(mk(40, () => 0.5499));         // none qualify
  await assertEquivalent(Array.from({ length: 40 }, (_, i) =>
    entry({ post_id: 'b' + i, user_id: 'u' + (i % 5),
            score: i === 39 ? 35 : 90 - i, exploration: 0.55 })));
  // Exploration vs urgent-dominant precedence.
  await assertEquivalent([
    ...Array.from({ length: 25 }, (_, i) =>
      entry({ post_id: 'dom' + i, user_id: 'dom', score: 90 - i, exploration: 0 })),
    ...Array.from({ length: 10 }, (_, i) =>
      entry({ post_id: 'exp' + i, user_id: 'e' + i, score: 80 - i, exploration: 1 }))
  ]);
});

test('hand fixtures: candidate limit, lambda normalisation, score bounds', async () => {
  const many = Array.from({ length: 90 }, (_, i) =>
    entry({ post_id: 'm' + i, user_id: 'u' + (i % 7), score: 100 - i * 0.5,
            exploration: i === 85 ? 1 : 0 }));
  await assertEquivalent(many);                                    // 80/81 boundary
  await assertEquivalent(many, { mmr_candidate_limit: 1 });
  await assertEquivalent(many, { mmr_candidate_limit: 500 });
  await assertEquivalent(many, { mmr_candidate_limit: 0 });
  await assertEquivalent(many, { mmr_lambda: 0 });
  await assertEquivalent(many, { mmr_lambda: 0.5 });
  await assertEquivalent(many, { mmr_lambda: 1 });
  await assertEquivalent(many, { mmr_lambda: 2 });
  await assertEquivalent(many, { mmr_lambda: -1 });
  // Client NaN lambda -> 0; server null lambda -> 0 (JSON has no NaN).
  await assertEquivalent(many, { mmr_lambda: null }, { mmrLambda: NaN });
  await assertEquivalent([entry({ score: 0 }), entry({ score: 100 }),
                          entry({ score: 50 })]);
});

test('large-n deterministic fixture (250)', async () => {
  let s = 123456789;
  const rnd = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  const topics = ['music', 'sports', 'food', 'travel', 'gaming', 'comedy'];
  await assertEquivalent(Array.from({ length: 250 }, (_, i) => entry({
    post_id: 'L' + i, user_id: 'u' + Math.floor(rnd() * 30),
    score: Math.round(rnd() * 200) / 2, exploration: rnd(),
    topics: topics.filter(() => rnd() < 0.3),
    sound_id: rnd() < 0.2 ? 's' + Math.floor(rnd() * 5) : null,
    media_type: ['video', 'photo', null][Math.floor(rnd() * 3)]
  })));
});

test('200 seeded fuzz fixtures match exactly', async () => {
  let s = 20261231;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  const topics = ['music', 'sports', 'food', 'travel', 'gaming', 'comedy', 'news'];
  for (let caseNo = 0; caseNo < 200; caseNo++) {
    const n = Math.floor(rnd() * 61);
    const creators = 1 + Math.floor(rnd() * 8);
    const entries = Array.from({ length: n }, (_, i) => entry({
      post_id: `f${caseNo}-${i}`,
      user_id: rnd() < 0.1 ? null : 'u' + Math.floor(rnd() * creators),
      // Quantised scores force frequent exact ties.
      score: Math.round(rnd() * 20) * 5,
      exploration: Math.round(rnd() * 20) / 20,
      topics: topics.filter(() => rnd() < 0.25),
      sound_id: rnd() < 0.25 ? 's' + Math.floor(rnd() * 4) : null,
      media_type: ['video', 'photo', 'text', null][Math.floor(rnd() * 4)]
    }));
    const options = {};
    if (rnd() < 0.3) options.mmr_lambda = Math.round(rnd() * 20) / 20;
    if (rnd() < 0.3) options.mmr_candidate_limit = 1 + Math.floor(rnd() * 90);
    try {
      await assertEquivalent(entries, options);
    } catch (err) {
      err.message = `fuzz case ${caseNo} (seed 20261231): ` + err.message;
      throw err;
    }
  }
});

test('invalid domain: operator rejects duplicates; policy dedupes/clamps/defaults', async () => {
  await assert.rejects(serverMmr([entry({ post_id: 'dup' }), entry({ post_id: 'dup' })]),
    /duplicate post_id/);
  const { rows } = await db.query(
    'SELECT public.rec_home_mmr_policy($1::jsonb) AS ids',
    [JSON.stringify([
      { post_id: 'a', user_id: 'u1', score: 150, ordinal: 0, stratum: 'fill' },
      { post_id: 'a', user_id: 'u1', score: 10, ordinal: 1, stratum: 'fill' },
      { post_id: 'b', user_id: 'u2', score: -5, ordinal: 2, stratum: 'fill' }
    ])]);
  assert.deepEqual([...rows[0].ids].sort(), ['a', 'b']);
  await assert.rejects(db.query(
    'SELECT public.rec_home_mmr_policy($1::jsonb)',
    [JSON.stringify([{ post_id: 'x', score: 1, ordinal: 0, stratum: 'bogus' }])]),
    /unknown stratum/);
  // Tightened invalid domain: duplicate ordinals, non-numeric options.
  await assert.rejects(db.query(
    'SELECT public.rec_mmr_rank($1::jsonb, $2::jsonb)',
    [JSON.stringify([{ post_id: 'a', score: 1, ordinal: 0 },
                     { post_id: 'b', score: 2, ordinal: 0 }]), '{}']),
    /duplicate ordinal/);
  await assert.rejects(serverMmr([entry()], { mmr_lambda: '0.5' }),
    /numeric mmr_lambda/);
  await assert.rejects(serverMmr([entry()], { mmr_candidate_limit: '80' }),
    /numeric mmr_lambda/);
  await assert.rejects(db.query(
    'SELECT public.rec_home_mmr_policy($1::jsonb)',
    [JSON.stringify([{ post_id: 'a', score: 1, ordinal: 0, stratum: 'fill' },
                     { post_id: 'b', score: 2, ordinal: 0, stratum: 'fill' }])]),
    /duplicate ordinal/);
});

test('strata mechanics: fill -> old_excess -> recycled -> own_excess', async () => {
  const mk = (stratum, n, base) => Array.from({ length: n }, (_, i) => ({
    post_id: `${stratum}-${i}`, user_id: `${stratum}-u${i % 4}`,
    score: base - i, exploration: 0, topics: [], stratum,
    last_seen_epoch: 1000 + i * 10, ordinal: 0
  }));
  const entries = [
    ...mk('own_excess', 8, 99), ...mk('recycled', 10, 95),
    ...mk('fill', 12, 90), ...mk('old_excess', 6, 85)
  ].map((e, i) => ({ ...e, ordinal: i }));
  const { rows } = await db.query(
    'SELECT public.rec_home_mmr_policy($1::jsonb) AS ids', [JSON.stringify(entries)]);
  const order = { fill: 0, old_excess: 1, recycled: 2, own_excess: 3 };
  const ranks = rows[0].ids.map(id => order[id.split('-')[0] === 'old' ? 'old_excess'
    : id.split('-')[0] === 'own' ? 'own_excess' : id.split('-')[0]]);
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), 'strata precedence');
  assert.equal(new Set(rows[0].ids).size, entries.length);
  // Starved: all recycled. 28-own: own_excess last.
  for (const fixture of [mk('recycled', 30, 90),
                         [...mk('fill', 20, 90), ...mk('own_excess', 28, 99)]]) {
    const f = fixture.map((e, i) => ({ ...e, ordinal: i }));
    const r = await db.query('SELECT public.rec_home_mmr_policy($1::jsonb) AS ids',
      [JSON.stringify(f)]);
    assert.equal(r.rows[0].ids.length, f.length);
    assert.equal(new Set(r.rows[0].ids).size, f.length);
  }
});

test('recycled stratum: oldest-seen first is FINAL order, MMR must not reverse', async () => {
  // Reviewer probe shape: r0 oldest -> r9 newest, scores increasing, so
  // score/MMR ordering would return r9..r0. Contract requires r0..r9.
  const recycled = Array.from({ length: 10 }, (_, i) => ({
    post_id: 'r' + i, user_id: 'ru' + i, score: 10 + i * 9,
    exploration: 0, topics: [], stratum: 'recycled',
    last_seen_epoch: 1000 + i * 100, ordinal: i
  }));
  const { rows } = await db.query(
    'SELECT public.rec_home_mmr_policy($1::jsonb) AS ids',
    [JSON.stringify(recycled)]);
  assert.deepEqual(rows[0].ids, recycled.map(e => e.post_id));
  // Mixed strata: recycled segment keeps oldest-first between old/own.
  const mixed = [
    { post_id: 'own1', user_id: 'own', score: 99, stratum: 'own_excess', ordinal: 0 },
    ...recycled.map((e, i) => ({ ...e, ordinal: i + 1 })),
    { post_id: 'fill1', user_id: 'f', score: 50, stratum: 'fill', ordinal: 11 }
  ];
  const r2 = await db.query('SELECT public.rec_home_mmr_policy($1::jsonb) AS ids',
    [JSON.stringify(mixed)]);
  assert.deepEqual(r2.rows[0].ids,
    ['fill1', ...recycled.map(e => e.post_id), 'own1']);
});
