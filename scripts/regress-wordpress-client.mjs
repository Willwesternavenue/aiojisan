// Regression tests for two silent-degradation bugs in the WordPress publish path.
//
//   1. listPublishedPostsWithPlaceholderImage treated ANY HTTP 400 as
//      end-of-pagination, so an unrelated 400 truncated the result set and the
//      backfill reported success on a partial list.
//   2. generateDraftForArticle published with no pillar category when category
//      resolution failed, producing a post absent from every section list and
//      mislabeled in the unfiltered one.
//
// This repo has no test framework, so these run standalone:
//   node scripts/regress-wordpress-client.mjs [repo-root]
// Exits non-zero on failure. Needs no network, database or credentials — global
// fetch is stubbed and the environment is faked.
//
// Group C is structural (it asserts on source order, not behavior): exercising
// generateDraftForArticle end to end would require mocking Supabase, the AI
// provider and the draft builder, which costs more than the one-line guard it
// would cover.

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.argv[2] ?? path.join(HERE, '..'));

// getEnv() validates import.meta.env, so vite's `define` replaces that object
// wholesale with values that satisfy the zod schema.
const FAKE_ENV = {
  MODE: 'test', DEV: true, PROD: false, SSR: true, BASE_URL: '/',
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  OPENAI_API_KEY: 'sk-test',
  WORDPRESS_BASE_URL: 'https://wp.example.com',
  WORDPRESS_USERNAME: 'user',
  WORDPRESS_APP_PASSWORD: 'app pass',
  ADMIN_SECRET: 'a'.repeat(20),
  CRON_SECRET: 'c'.repeat(20),
};

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    console.log(`  FAIL  ${name}${detail ? ` -- ${detail}` : ''}`);
  }
};

// ── fetch stub ───────────────────────────────────────────────────────────────
let handler = () => {
  throw new Error('no handler set');
};
const calls = [];
globalThis.fetch = async (url, opts = {}) => {
  calls.push({ url: String(url), opts });
  const r = handler(String(url), opts, calls.length);
  return {
    ok: r.status >= 200 && r.status < 300,
    status: r.status,
    text: async () => r.body ?? '',
    json: async () => JSON.parse(r.body ?? 'null'),
  };
};

const pageOf = u => Number(new URL(u).searchParams.get('page') ?? '1');
const PLACEHOLDER = 125; // PLACEHOLDER_MEDIA_ID in the client
const wpPost = (id, media) => ({
  id,
  slug: `s${id}`,
  featured_media: media,
  title: { rendered: `T${id}` },
  excerpt: { rendered: `E${id}` },
});
const fullPage = () =>
  JSON.stringify(Array.from({ length: 100 }, (_, i) => wpPost(i + 1, i < 3 ? PLACEHOLDER : 999)));

console.log(`regress-wordpress-client  root=${ROOT}`);

const server = await createServer({
  root: ROOT,
  configFile: false,
  logLevel: 'error',
  resolve: { alias: { '@': path.join(ROOT, 'src') } },
  define: { 'import.meta.env': JSON.stringify(FAKE_ENV) },
});

try {
  const { listPublishedPostsWithPlaceholderImage, createWordPressDraft } =
    await server.ssrLoadModule('/src/services/wordpress/client.ts');

  console.log('\n[A] listPublishedPostsWithPlaceholderImage — pagination');

  // A1: the real end-of-pagination signal stops cleanly, keeping what it collected.
  handler = u =>
    pageOf(u) === 1
      ? { status: 200, body: fullPage() }
      : {
          status: 400,
          body: '{"code":"rest_post_invalid_page_number","message":"The page number requested is larger than the number of pages available."}',
        };
  let res = await listPublishedPostsWithPlaceholderImage();
  ok('A1 invalid_page_number ends pagination without throwing', res.length === 3, `got ${res.length}`);
  ok('A1 keeps the placeholder posts already collected', res.map(p => p.id).join(',') === '1,2,3',
     res.map(p => p.id).join(','));

  // A2: the regression. An unrelated 400 must propagate, not truncate silently.
  handler = u =>
    pageOf(u) === 1
      ? { status: 200, body: fullPage() }
      : { status: 400, body: '{"code":"rest_invalid_param","message":"Invalid parameter(s): per_page"}' };
  let threw = null;
  try {
    await listPublishedPostsWithPlaceholderImage();
  } catch (e) {
    threw = e;
  }
  ok('A2 an unrelated 400 throws instead of truncating', threw !== null,
     threw === null ? 'returned a partial list silently — the bug is back' : '');
  ok('A2 the error carries the real status', threw ? /WordPress API error 400/.test(String(threw)) : false,
     String(threw).slice(0, 120));

  // A3: a 5xx propagates too.
  handler = () => ({ status: 500, body: 'upstream exploded' });
  threw = null;
  try {
    await listPublishedPostsWithPlaceholderImage();
  } catch (e) {
    threw = e;
  }
  ok('A3 a 500 propagates', threw !== null && /WordPress API error 500/.test(String(threw)),
     String(threw).slice(0, 120));

  // A4: happy path across pages, terminating on a short page.
  handler = u => {
    const p = pageOf(u);
    if (p === 1) return { status: 200, body: fullPage() };
    if (p === 2) return { status: 200, body: JSON.stringify([wpPost(201, PLACEHOLDER), wpPost(202, 999)]) };
    return { status: 200, body: '[]' };
  };
  res = await listPublishedPostsWithPlaceholderImage();
  ok('A4 collects across pages and stops on a short page', res.map(p => p.id).join(',') === '1,2,3,201',
     res.map(p => p.id).join(','));

  console.log('\n[B] createWordPressDraft — the mechanism that made bug 2 silent');

  handler = () => ({ status: 200, body: '{"id":4242}' });
  await createWordPressDraft('t', 'b', 'e', 'slug', 'publish', []);
  let body = JSON.parse(calls.at(-1).opts.body);
  ok('B1 an empty categories array omits the categories key entirely',
     !('categories' in body), JSON.stringify(Object.keys(body)));

  await createWordPressDraft('t', 'b', 'e', 'slug', 'publish', [7, 8]);
  body = JSON.parse(calls.at(-1).opts.body);
  ok('B2 a populated categories array is sent', JSON.stringify(body.categories) === '[7,8]',
     JSON.stringify(body.categories));

  console.log('\n[C] generateDraftForArticle — guard placement (structural)');

  const src = fs.readFileSync(path.join(ROOT, 'src/services/drafts/generate.ts'), 'utf8');
  const guardAt = src.indexOf('if (categoryIds.length === 0)');
  const publishAt = src.indexOf('await createWordPressDraft(');
  const warnAt = src.indexOf("logger.warn('Pillar category assignment failed'");
  const draftRowAt = src.indexOf("db.from('generated_drafts')");
  ok('C1 the guard exists', guardAt !== -1);
  ok('C2 the guard precedes the publish call', guardAt !== -1 && publishAt !== -1 && guardAt < publishAt,
     `guard@${guardAt} publish@${publishAt}`);
  ok('C3 the guard follows the per-pillar warn, so partial failures still publish',
     warnAt !== -1 && guardAt > warnAt, `warn@${warnAt} guard@${guardAt}`);
  ok('C4 the guard throws rather than continuing',
     /if \(categoryIds\.length === 0\) \{\s*throw new Error\(/.test(src));
  ok('C5 no generated_drafts row is written before the publish call',
     draftRowAt !== -1 && publishAt < draftRowAt, `publish@${publishAt} draftRow@${draftRowAt}`);
} finally {
  await server.close();
}

console.log(`\n${fail === 0 ? 'ALL GREEN' : 'FAILURES'}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
