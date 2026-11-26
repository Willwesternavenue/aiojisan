// Reusable query helpers — server-side only
// All functions use the admin client

import { getAdminClient } from './server';
import { createLogger } from '@/lib/logger';
import type { Source, Article, ArticleWithInsights, GeneratedDraft } from '@/types';

const logger = createLogger('queries');

// ── Sources ──────────────────────────────────────────────────────────────────

export async function getEnabledSources() {
  const db = getAdminClient();
  const { data, error } = await db
    .from('sources')
    .select('*')
    .eq('enabled', true)
    .order('priority', { ascending: false });

  if (error) throw new Error(`getEnabledSources: ${error.message}`);
  return data as Source[];
}

export async function getAllSources() {
  const db = getAdminClient();
  const { data, error } = await db
    .from('sources')
    .select('*')
    .order('priority', { ascending: false });

  if (error) throw new Error(`getAllSources: ${error.message}`);
  return data as Source[];
}

export async function getSourceById(id: string) {
  const db = getAdminClient();
  const { data, error } = await db
    .from('sources')
    .select('*')
    .eq('id', id)
    .single();

  if (error) throw new Error(`getSourceById: ${error.message}`);
  return data as Source;
}

// ── Articles ─────────────────────────────────────────────────────────────────

export async function getUnprocessedArticles(limit = 50) {
  const db = getAdminClient();
  // Articles with no AI insights yet
  const { data, error } = await db
    .from('articles')
    .select('*, sources(name, source_type)')
    .is('article_ai_insights', null)
    .order('fetched_at', { ascending: false })
    .limit(limit);

  if (error) throw new Error(`getUnprocessedArticles: ${error.message}`);
  return data;
}

const ARTICLE_FEED_SELECT_LEFT = `
  *,
  sources(name, source_type),
  article_ai_insights(*),
  article_actions(action_type)
`;

const ARTICLE_FEED_SELECT_INNER = `
  *,
  sources(name, source_type),
  article_ai_insights!inner(*),
  article_actions(action_type)
`;

export async function getArticlesFeed(options: {
  limit?: number;
  offset?: number;
  sourceId?: string;
  sortBy?: 'newest' | 'score' | 'blog' | 'x';
  minScore?: number;
  favorites?: boolean;
  excluded?: boolean;
  drafted?: boolean;
} = {}) {
  const db = getAdminClient();
  const { limit = 50, offset = 0, sortBy = 'newest' } = options;

  // 新着順: 従来どおり fetched_at
  if (sortBy === 'newest') {
    let query = db
      .from('articles')
      .select(ARTICLE_FEED_SELECT_LEFT)
      .order('fetched_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (options.sourceId) {
      query = query.eq('source_id', options.sourceId);
    }

    const { data, error } = await query;
    if (error) throw new Error(`getArticlesFeed: ${error.message}`);
    return data as ArticleWithInsights[];
  }

  // スコア系: DB 上で「insights あり」を先頭（スコア降順）、その後「未処理」を新着順。
  // 直近 N 件だけ取ってクライアントソートすると、未処理ばかりでスコアが全部空に見えるのを防ぐ。
  const scoreColumn =
    sortBy === 'score'
      ? 'overall_score'
      : sortBy === 'blog'
        ? 'blog_post_potential_score'
        : 'x_post_potential_score';

  let countQuery = db
    .from('articles')
    .select('id, article_ai_insights!inner(article_id)', { count: 'exact', head: true });
  if (options.sourceId) {
    countQuery = countQuery.eq('source_id', options.sourceId);
  }
  const { count: processedTotal, error: countError } = await countQuery;
  if (countError) throw new Error(`getArticlesFeed: ${countError.message}`);
  const processedCount = processedTotal ?? 0;

  const fetchProcessedRange = async (from: number, to: number) => {
    if (from > to) return [] as ArticleWithInsights[];
    let q = db
      .from('articles')
      .select(ARTICLE_FEED_SELECT_INNER)
      .order(scoreColumn, { ascending: false, foreignTable: 'article_ai_insights' })
      .order('fetched_at', { ascending: false })
      .range(from, to);
    if (options.sourceId) {
      q = q.eq('source_id', options.sourceId);
    }
    const { data, error } = await q;
    if (error) throw new Error(`getArticlesFeed: ${error.message}`);
    return (data ?? []) as ArticleWithInsights[];
  };

  const fetchUnprocessedRange = async (from: number, to: number) => {
    if (from > to) return [] as ArticleWithInsights[];
    let q = db
      .from('articles')
      .select(ARTICLE_FEED_SELECT_LEFT)
      .is('article_ai_insights', null)
      .order('fetched_at', { ascending: false })
      .range(from, to);
    if (options.sourceId) {
      q = q.eq('source_id', options.sourceId);
    }
    const { data, error } = await q;
    if (error) throw new Error(`getArticlesFeed: ${error.message}`);
    return (data ?? []) as ArticleWithInsights[];
  };

  const end = offset + limit - 1;

  if (end < processedCount) {
    return fetchProcessedRange(offset, end);
  }

  if (offset >= processedCount) {
    return fetchUnprocessedRange(offset - processedCount, end - processedCount);
  }

  const fromProcessed = offset;
  const toProcessed = processedCount - 1;
  const processedRows = await fetchProcessedRange(fromProcessed, toProcessed);
  const need = limit - processedRows.length;
  const unprocessedRows =
    need > 0 ? await fetchUnprocessedRange(0, need - 1) : [];

  return [...processedRows, ...unprocessedRows];
}

export async function getArticleById(id: string) {
  const db = getAdminClient();
  const { data, error } = await db
    .from('articles')
    .select(`
      *,
      sources(name, source_type),
      article_ai_insights(*),
      article_actions(*)
    `)
    .eq('id', id)
    .single();

  if (error) throw new Error(`getArticleById: ${error.message}`);
  return data as ArticleWithInsights;
}

/**
 * Of these candidate URLs, which do we already have?
 *
 * One query per batch instead of one per candidate: the per-candidate version
 * was asking "do I have this URL?" 572 times a run, 96 runs a day — some 55,000
 * round trips to answer a question that fits in 22.
 *
 * Both URL columns are checked. `original_url` is where the feed pointed us and
 * `canonical_url` is what the page claims to be; for a syndicated article they
 * differ, and matching only the canonical meant the feed's own URL was never
 * recognised, so the page was fetched again every run just to be discarded.
 */
export async function getKnownCandidateUrls(urls: string[]): Promise<Set<string>> {
  const known = new Set<string>();
  if (urls.length === 0) return known;

  const db = getAdminClient();
  // PostgREST puts the whole list in the query string, so keep each one short
  // enough to stay well inside the URL length a proxy will carry.
  const CHUNK = 40;

  for (let i = 0; i < urls.length; i += CHUNK) {
    const chunk = urls.slice(i, i + CHUNK);

    for (const column of ['canonical_url', 'original_url'] as const) {
      const { data, error } = await db
        .from('articles')
        .select(column)
        .in(column, chunk);

      // A failed lookup must not be read as "we don't have it" — that would
      // republish work we already did. Let the caller's error handling see it.
      if (error) throw new Error(`getKnownCandidateUrls(${column}): ${error.message}`);
      for (const row of data ?? []) known.add((row as Record<string, string>)[column]);
    }
  }

  return known;
}

export async function articleExistsByHash(hash: string): Promise<boolean> {
  const db = getAdminClient();
  const { count, error } = await db
    .from('articles')
    .select('id', { count: 'exact', head: true })
    .eq('hash', hash);

  if (error) throw new Error(`articleExistsByHash: ${error.message}`);
  return (count ?? 0) > 0;
}

// ── Skipped candidates ───────────────────────────────────────────────────────
// A candidate we fetched and then discarded on purpose. Both reasons below are
// properties of the URL rather than of the moment, so re-fetching it on the
// next run can only reach the same conclusion. Transient trouble — a timeout,
// a 500, a write that failed — is deliberately NOT remembered here: those must
// be retried.

/**
 * How long a discarded candidate stays discarded. The reasons we remember are
 * properties of the URL, so re-checking buys nothing on the next run — but a
 * fixed extractor or a lifted paywall should be picked up eventually, which is
 * why a skip expires at all. Rows past the window are no longer in effect and
 * get purged, so the table and the sources page show only live decisions.
 */
export const SKIP_RECHECK_DAYS = 7;

export type SkipReason =
  | 'thin_body'          // fetched fine, carried no usable text, no feed summary to use
  | 'duplicate_content'; // already stored under a different URL

/**
 * This source's remembered skips that are still inside the recheck window.
 *
 * Never throws. The cache is an optimisation, and a run that cannot read it
 * must still ingest — it just does the wasted fetches it did before.
 */
export async function getSkippedCandidateUrls(
  sourceId: string,
  recheckAfterDays: number = SKIP_RECHECK_DAYS,
): Promise<Map<string, SkipReason>> {
  const db = getAdminClient();
  const cutoff = new Date(Date.now() - recheckAfterDays * 86_400_000).toISOString();

  const { data, error } = await db
    .from('skipped_candidates')
    .select('url, reason')
    .eq('source_id', sourceId)
    .gte('last_attempt_at', cutoff);

  if (error) {
    logger.warn('Could not read the skipped-candidate cache', { error: error.message });
    return new Map();
  }
  return new Map((data ?? []).map(row => [row.url as string, row.reason as SkipReason]));
}

export interface SkippedCandidateRow {
  url: string;
  reason: SkipReason;
  detail: string | null;
  attempts: number;
  first_attempt_at: string;
  last_attempt_at: string;
  sources: { name: string } | null;
}

/**
 * Everything the pipeline is currently choosing not to fetch, for the sources
 * page. A skip is a decision the system made on its own, so it has to be
 * visible: an invisible one is how a source goes quiet without anyone noticing.
 */
export async function getSkippedCandidates(limit = 100): Promise<SkippedCandidateRow[]> {
  const db = getAdminClient();
  const cutoff = new Date(Date.now() - SKIP_RECHECK_DAYS * 86_400_000).toISOString();

  const { data, error } = await db
    .from('skipped_candidates')
    .select('url, reason, detail, attempts, first_attempt_at, last_attempt_at, sources(name)')
    .gte('last_attempt_at', cutoff)
    .order('attempts', { ascending: false })
    .limit(limit);

  if (error) return [];
  return (data ?? []) as unknown as SkippedCandidateRow[];
}

/**
 * Drop skips that have passed their recheck window. They no longer suppress
 * anything, so keeping them would only inflate the table and put decisions on
 * the sources page that are not actually in force. Never throws.
 */
export async function purgeExpiredSkips(): Promise<void> {
  const db = getAdminClient();
  const cutoff = new Date(Date.now() - SKIP_RECHECK_DAYS * 86_400_000).toISOString();

  const { error } = await db.from('skipped_candidates').delete().lt('last_attempt_at', cutoff);
  if (error) logger.warn('Failed to purge expired skips', { error: error.message });
}

/**
 * Record that this candidate was fetched and discarded, so the next run skips
 * it without downloading the page. Never throws, for the same reason.
 */
export async function rememberSkippedCandidate(opts: {
  url: string;
  sourceId: string;
  reason: SkipReason;
  detail?: string;
}): Promise<void> {
  const db = getAdminClient();
  const { error } = await db.rpc('remember_skipped_candidate', {
    p_url: opts.url,
    p_source_id: opts.sourceId,
    p_reason: opts.reason,
    p_detail: opts.detail ?? null,
  });

  if (error) {
    logger.warn('Could not remember a discarded candidate', {
      url: opts.url,
      error: error.message,
    });
  }
}

// ── Drafts ───────────────────────────────────────────────────────────────────

export interface DraftListRow {
  id: string;
  article_id: string;
  draft_title: string;
  status: GeneratedDraft['status'];
  wordpress_post_id: number | null;
  created_at: string;
  articles: Pick<Article, 'title' | 'canonical_url'> | null;
}

// Paginated drafts list. Selects only the columns the list renders — notably
// NOT draft_body/draft_outline, which are large and unused here.
export async function getDraftsPage(
  page = 1,
  pageSize = 50,
): Promise<{ rows: DraftListRow[]; total: number }> {
  const db = getAdminClient();
  const safePage = Math.max(1, page);
  const from = (safePage - 1) * pageSize;
  const to = from + pageSize - 1;

  const { data, error, count } = await db
    .from('generated_drafts')
    .select(
      'id, article_id, draft_title, status, wordpress_post_id, created_at, articles(title, canonical_url)',
      { count: 'exact' },
    )
    .order('created_at', { ascending: false })
    .range(from, to);

  if (error) throw new Error(`getDraftsPage: ${error.message}`);
  // Supabase infers the to-one `articles` join as an array; at runtime it is a
  // single object (as the rest of the app relies on). Cast through unknown.
  return { rows: (data ?? []) as unknown as DraftListRow[], total: count ?? 0 };
}

// ── Dashboard stats ──────────────────────────────────────────────────────────

export async function getDashboardStats() {
  const db = getAdminClient();

  const [sourcesRes, newArticlesRes, highScoreRes, draftsRes] = await Promise.all([
    db.from('sources').select('id', { count: 'exact', head: true }).eq('enabled', true),
    db.from('articles').select('id', { count: 'exact', head: true })
      .gte('fetched_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()),
    db.from('article_ai_insights').select('id', { count: 'exact', head: true })
      .gte('overall_score', 7),
    db.from('generated_drafts').select('id', { count: 'exact', head: true })
      .gte('created_at', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()),
  ]);

  return {
    enabledSources: sourcesRes.count ?? 0,
    newArticlesToday: newArticlesRes.count ?? 0,
    highScoreItems: highScoreRes.count ?? 0,
    draftsThisWeek: draftsRes.count ?? 0,
  };
}
