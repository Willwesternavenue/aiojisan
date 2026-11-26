-- Candidate URLs that were fetched and then deliberately discarded.
--
-- The pipeline dedups on canonical_url before fetching, so a feed entry whose
-- URL differs from the canonical link on the page itself is never recognised:
-- the article is stored under its canonical URL, the feed keeps offering the
-- other one, and we download and throw away the same page on every run. Four
-- URLs were being fetched 96 times a day each on that basis. A page we can
-- fetch but cannot use — a premium article whose body is withheld, with a feed
-- summary too short to stand in — repeats for the same reason.
--
-- Remembering the candidate URL turns both into one lookup per run. The
-- decision is deliberately not permanent: last_attempt_at lets the pipeline
-- re-check a URL after a while, so a fixed extractor or a lifted paywall is
-- picked up instead of blacklisted for ever.

CREATE TABLE skipped_candidates (
  url              TEXT PRIMARY KEY,
  source_id        UUID REFERENCES sources(id) ON DELETE CASCADE,
  reason           TEXT NOT NULL,   -- 'thin_body' | 'duplicate_content'
  detail           TEXT,
  attempts         INT NOT NULL DEFAULT 1,
  first_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The per-run lookup is "this source's skips still inside the recheck window".
CREATE INDEX idx_skipped_candidates_source
  ON skipped_candidates(source_id, last_attempt_at DESC);

-- Upsert that counts attempts instead of resetting them, so the table shows how
-- long a URL has been going nowhere. PostgREST's own upsert replaces the row,
-- which would lose that.
CREATE OR REPLACE FUNCTION remember_skipped_candidate(
  p_url       TEXT,
  p_source_id UUID,
  p_reason    TEXT,
  p_detail    TEXT
) RETURNS VOID
LANGUAGE sql
AS $$
  INSERT INTO skipped_candidates (url, source_id, reason, detail)
  VALUES (p_url, p_source_id, p_reason, p_detail)
  ON CONFLICT (url) DO UPDATE
    SET reason          = EXCLUDED.reason,
        detail          = EXCLUDED.detail,
        attempts        = skipped_candidates.attempts + 1,
        last_attempt_at = NOW();
$$;

-- Server-only table: the app reads and writes it via the service role, which
-- bypasses RLS. Enable RLS with no policies so anon/authenticated get nothing.
ALTER TABLE skipped_candidates ENABLE ROW LEVEL SECURITY;
