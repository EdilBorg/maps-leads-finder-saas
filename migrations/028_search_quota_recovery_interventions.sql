-- Audit uncertain commercial search holds that have no provider reservation
-- identity and therefore cannot be represented as provider remote executions.
CREATE TABLE IF NOT EXISTS search_quota_recovery_interventions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hold_id UUID NOT NULL UNIQUE REFERENCES search_quota_holds(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  search_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  reason TEXT NOT NULL,
  resolution_action TEXT CHECK (resolution_action IN ('confirm_sent', 'confirm_not_sent')),
  evidence_type TEXT CHECK (evidence_type IN ('provider_confirmation', 'request_trace', 'operator_review')),
  evidence TEXT,
  actor_user_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  resolved_at TIMESTAMPTZ,
  CONSTRAINT search_quota_recovery_intervention_resolution_check CHECK (
    (status = 'open' AND resolution_action IS NULL AND evidence_type IS NULL
      AND evidence IS NULL AND actor_user_id IS NULL AND resolved_at IS NULL)
    OR
    (status = 'resolved' AND resolution_action IS NOT NULL AND evidence_type IS NOT NULL
      AND length(btrim(evidence)) >= 20 AND actor_user_id IS NOT NULL AND resolved_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS search_quota_recovery_interventions_open_idx
  ON search_quota_recovery_interventions (created_at)
  WHERE status = 'open';
