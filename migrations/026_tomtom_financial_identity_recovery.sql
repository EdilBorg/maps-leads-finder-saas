-- Allow TomTom intervention rows to record an explicit, unresolved financial
-- identity without fabricating a provider period. Other remote executions and
-- financially verified TomTom reservations still require period_start.
ALTER TABLE pending_remote_executions
  ALTER COLUMN period_start DROP NOT NULL;

ALTER TABLE pending_remote_executions
  ALTER COLUMN reserved_results DROP NOT NULL,
  ALTER COLUMN reserved_cost_micro_usd DROP NOT NULL,
  ALTER COLUMN reserved_api_calls DROP NOT NULL;

ALTER TABLE pending_remote_executions
  DROP CONSTRAINT IF EXISTS pending_remote_period_identity_check;

ALTER TABLE pending_remote_executions
  ADD CONSTRAINT pending_remote_period_identity_check
  CHECK (
    period_start IS NOT NULL
    OR (
      provider_code = 'tomtom'
      AND (
        (metadata->>'financial_identity' = 'unverified'
          AND status = 'intervention'
          AND reserved_results IS NULL
          AND reserved_cost_micro_usd IS NULL
          AND reserved_api_calls IS NULL)
        OR
        (metadata->>'financial_identity' = 'not_applicable'
          AND status IN ('intervention', 'resolved', 'expired')
          AND reserved_results = 0
          AND reserved_cost_micro_usd = 0
          AND reserved_api_calls = 0)
      )
    )
  );
