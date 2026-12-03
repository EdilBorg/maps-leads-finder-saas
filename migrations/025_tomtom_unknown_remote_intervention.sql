-- TomTom Discover is synchronous and does not expose a recoverable task ID.
-- Unknown outcomes are therefore parked for audited human resolution.
ALTER TABLE pending_remote_executions
  DROP CONSTRAINT IF EXISTS pending_remote_executions_provider_code_check;

ALTER TABLE pending_remote_executions
  ADD CONSTRAINT pending_remote_executions_provider_code_check
  CHECK (provider_code IN ('apify', 'brightdata', 'dataforseo', 'tomtom'));

CREATE TABLE IF NOT EXISTS tomtom_intervention_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pending_remote_id UUID NOT NULL UNIQUE REFERENCES pending_remote_executions(id) ON DELETE RESTRICT,
  actor_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  action TEXT NOT NULL CHECK (action IN ('confirm_sent', 'confirm_not_sent')),
  previous_status TEXT NOT NULL CHECK (previous_status = 'intervention'),
  new_status TEXT NOT NULL CHECK (new_status IN ('resolved', 'expired')),
  evidence_type TEXT NOT NULL CHECK (evidence_type IN ('provider_confirmation', 'request_trace', 'operator_review')),
  evidence TEXT NOT NULL CHECK (length(btrim(evidence)) >= 20),
  actual_results INTEGER CHECK (actual_results IS NULL OR actual_results >= 0),
  actual_cost_micro_usd BIGINT CHECK (actual_cost_micro_usd IS NULL OR actual_cost_micro_usd >= 0),
  resolved_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS tomtom_intervention_events_actor_idx
  ON tomtom_intervention_events (actor_user_id, resolved_at DESC);
