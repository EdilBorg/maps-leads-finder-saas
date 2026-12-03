-- Commercial search units: one-time Free offer for accounts created after this migration,
-- and 30 units per Pro subscription period. Legacy rows and lead quota history remain intact.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS free_search_granted_at TIMESTAMPTZ;

ALTER TABLE users
  ALTER COLUMN free_search_granted_at SET DEFAULT NOW();

UPDATE plans
SET max_searches_per_month = 30,
    max_results_per_month = 0,
    description = 'Plano Pro — 30 pesquisas por ciclo de 30 dias.',
    features = (COALESCE(features, '{}'::jsonb) - 'unlimitedSearches' - 'deliveredLeadsPerPeriod')
      || '{"periodDays":30,"searchesPerPeriod":30}'::jsonb,
    updated_at = NOW()
WHERE LOWER(name) = 'pro';

CREATE TABLE IF NOT EXISTS search_quota_holds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Keep consumption history if old search rows are later removed by retention.
  search_id UUID NOT NULL,
  quota_type TEXT NOT NULL CHECK (quota_type IN ('free', 'pro')),
  period_start TIMESTAMPTZ,
  period_end TIMESTAMPTZ,
  requested_limit INTEGER NOT NULL CHECK (requested_limit IN (100, 200, 300, 400, 500)),
  units INTEGER NOT NULL CHECK (units IN (1, 2)),
  status TEXT NOT NULL DEFAULT 'held'
    CHECK (status IN ('held', 'pending_remote', 'committed', 'released')),
  idempotency_key TEXT NOT NULL,
  hold_expires_at TIMESTAMPTZ,
  committed_at TIMESTAMPTZ,
  release_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT search_quota_hold_period_chk CHECK (
    (quota_type = 'free' AND period_start IS NULL AND period_end IS NULL)
    OR (quota_type = 'pro' AND period_start IS NOT NULL AND period_end > period_start)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS search_quota_holds_search_uidx ON search_quota_holds (search_id);
CREATE UNIQUE INDEX IF NOT EXISTS search_quota_holds_idempotency_uidx ON search_quota_holds (idempotency_key);
CREATE INDEX IF NOT EXISTS search_quota_holds_user_period_status_idx
  ON search_quota_holds (user_id, quota_type, period_start, status);
CREATE INDEX IF NOT EXISTS search_quota_holds_expiry_idx
  ON search_quota_holds (hold_expires_at) WHERE status = 'held';
