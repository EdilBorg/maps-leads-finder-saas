-- Keep unresolved TomTom financial identity distinct from both verified
-- reservations and cases where no per-user financial reservation applies.
-- This migration does not alter reservation or event data.
ALTER TABLE pending_remote_executions
  DROP CONSTRAINT IF EXISTS pending_remote_period_identity_check;

ALTER TABLE pending_remote_executions
  ADD CONSTRAINT pending_remote_period_identity_check
  CHECK (
    CASE
      WHEN provider_code = 'tomtom' AND metadata->>'financial_identity' = 'unverified' THEN
        status = 'intervention'
        AND period_start IS NULL
        AND reserved_results IS NULL
        AND reserved_cost_micro_usd IS NULL
        AND reserved_api_calls IS NULL
      WHEN provider_code = 'tomtom' AND metadata->>'financial_identity' = 'not_applicable' THEN
        status IN ('intervention', 'resolved', 'expired')
        AND period_start IS NULL
        AND reserved_results IS NOT NULL AND reserved_results = 0
        AND reserved_cost_micro_usd IS NOT NULL AND reserved_cost_micro_usd = 0
        AND reserved_api_calls IS NOT NULL AND reserved_api_calls = 0
      ELSE
        period_start IS NOT NULL
        AND reserved_results IS NOT NULL
        AND reserved_cost_micro_usd IS NOT NULL
        AND reserved_api_calls IS NOT NULL
    END
  );
