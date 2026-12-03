'use strict';

const providerUsageService = require('./providerUsageService');
const searchQuotaService = require('./searchQuotaService');
function getPool() { return require('../db/pool').getPool(); }

async function listPendingTomTomInterventions({ limit = 100 } = {}) {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 100));
  const { rows } = await getPool().query(
    `SELECT r.id, r.user_id, r.search_id, r.status, r.period_start,
            r.reserved_results, r.reserved_cost_micro_usd, r.reserved_api_calls,
            r.metadata, r.last_error, r.created_at, r.updated_at
     FROM pending_remote_executions r
     WHERE r.provider_code = 'tomtom' AND r.status = 'intervention'
       AND r.external_run_id IS NULL
     ORDER BY r.created_at ASC LIMIT $1`, [safeLimit]
  );
  return rows;
}

function validateResolution(input) {
  const body = input || {};
  const action = String(body.action || '');
  const evidenceType = String(body.evidenceType || '');
  const evidence = String(body.evidence || '').trim();
  if (!['confirm_sent', 'confirm_not_sent'].includes(action)) {
    const err = new Error('Acção de intervenção inválida.'); err.code = 'INTERVENTION_INVALID_ACTION'; throw err;
  }
  if (!['provider_confirmation', 'request_trace', 'operator_review'].includes(evidenceType)
    || evidence.length < 20) {
    const err = new Error('Tipo e descrição de evidência são obrigatórios (mínimo 20 caracteres).');
    err.code = 'INTERVENTION_EVIDENCE_REQUIRED'; throw err;
  }
  let actualResults = null;
  let actualCostMicroUsd = null;
  if (action === 'confirm_sent') {
    if (!Number.isSafeInteger(Number(body.actualResults)) || Number(body.actualResults) < 0
      || !/^\d+$/.test(String(body.actualCostMicroUsd == null ? '' : body.actualCostMicroUsd))) {
      const err = new Error('Para confirmar envio, indica resultados e custo real em micro-USD comprovados.');
      err.code = 'INTERVENTION_METRICS_REQUIRED'; throw err;
    }
    actualResults = Number(body.actualResults);
    actualCostMicroUsd = String(body.actualCostMicroUsd);
  }
  return { action, evidenceType, evidence, actualResults, actualCostMicroUsd };
}

async function resolveTomTomIntervention({ id, actorUserId, input }) {
  const resolution = validateResolution(input);
  if (!actorUserId) { const err = new Error('Operador não identificado.'); err.code = 'INTERVENTION_ACTOR_REQUIRED'; throw err; }
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const initial = await client.query(
      `SELECT user_id FROM pending_remote_executions
       WHERE id = $1 AND provider_code = 'tomtom' AND external_run_id IS NULL`, [id]
    );
    if (!initial.rows[0]) {
      const err = new Error('Intervenção TomTom não encontrada.'); err.code = 'INTERVENTION_NOT_FOUND'; throw err;
    }
    await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [initial.rows[0].user_id]);
    const { rows } = await client.query(
      `SELECT * FROM pending_remote_executions
       WHERE id = $1 AND provider_code = 'tomtom' AND external_run_id IS NULL FOR UPDATE`, [id]
    );
    const row = rows[0];
    if (!row) { const err = new Error('Intervenção TomTom não encontrada.'); err.code = 'INTERVENTION_NOT_FOUND'; throw err; }
    const existing = await client.query(
      `SELECT action, new_status FROM tomtom_intervention_events WHERE pending_remote_id = $1`, [id]
    );
    if (existing.rows[0]) {
      if (existing.rows[0].action !== resolution.action) {
        const err = new Error('A intervenção já foi resolvida com outra decisão.'); err.code = 'INTERVENTION_ALREADY_RESOLVED'; throw err;
      }
      await client.query('COMMIT');
      return { ok: true, replayed: true, status: existing.rows[0].new_status };
    }
    if (row.status !== 'intervention') {
      const err = new Error('A intervenção já não está num estado resolúvel.'); err.code = 'INTERVENTION_INVALID_STATE'; throw err;
    }

    const metadata = row.metadata || {};
    const globalReserve = metadata.global || null;
    if (resolution.action === 'confirm_sent') {
      if (Number(row.reserved_results) > 0 || Number(row.reserved_api_calls) > 0
        || BigInt(String(row.reserved_cost_micro_usd || 0)) > 0n) await providerUsageService.commit({
        userId: row.user_id, providerCode: 'tomtom', periodStart: row.period_start,
        reservedResults: row.reserved_results, reservedCostMicroUsd: row.reserved_cost_micro_usd,
        reservedApiCalls: row.reserved_api_calls, actualResults: resolution.actualResults,
        actualApiCalls: 1, actualCostMicroUsd: resolution.actualCostMicroUsd,
        searchId: row.search_id,
        idempotencyKey: `commit:${row.user_id}:${row.search_id}:tomtom`,
        client, unitCostMicroUsd: row.unit_cost_micro_usd,
        fixedExecutionCostMicroUsd: row.fixed_execution_cost_micro_usd,
        includeFixedCost: row.include_fixed_cost,
      });
      if (globalReserve && globalReserve.periodStart) {
        await providerUsageService.commitGlobalTomTomCalls(
          globalReserve.periodStart, globalReserve.reservedCalls || 0, 1,
          { idempotencyKey: `gcommit:${row.user_id}:${row.search_id}:tomtom`, searchId: row.search_id, userId: row.user_id, client }
        );
      }
      await searchQuotaService.resolvePendingRemoteQuota(client, { userId: row.user_id, searchId: row.search_id, sent: true });
    } else {
      if (Number(row.reserved_results) > 0 || Number(row.reserved_api_calls) > 0
        || BigInt(String(row.reserved_cost_micro_usd || 0)) > 0n) await providerUsageService.release({
        userId: row.user_id, providerCode: 'tomtom', periodStart: row.period_start,
        reservedResults: row.reserved_results, reservedCostMicroUsd: row.reserved_cost_micro_usd,
        reservedApiCalls: row.reserved_api_calls, searchId: row.search_id,
        idempotencyKey: `release:${row.user_id}:${row.search_id}:tomtom`,
        client, reason: 'admin_evidence_confirmed_not_sent',
      });
      if (globalReserve && globalReserve.periodStart) {
        await providerUsageService.releaseGlobalTomTomCalls(
          globalReserve.periodStart, globalReserve.reservedCalls || 0,
          { idempotencyKey: `grelease:${row.user_id}:${row.search_id}:tomtom`, searchId: row.search_id, userId: row.user_id, client }
        );
      }
      await searchQuotaService.resolvePendingRemoteQuota(client, { userId: row.user_id, searchId: row.search_id, sent: false });
    }

    const newStatus = resolution.action === 'confirm_sent' ? 'resolved' : 'expired';
    await client.query(
      `UPDATE pending_remote_executions SET status = $2,
         actual_results = $3, actual_cost_micro_usd = $4, actual_api_calls = $5,
         resolved_at = clock_timestamp(), lease_owner = NULL, lease_expires_at = NULL,
         last_error = NULL,
         metadata = COALESCE(metadata, '{}'::jsonb) || $6::jsonb,
         updated_at = clock_timestamp()
       WHERE id = $1 AND status = 'intervention'`,
      [id, newStatus, resolution.actualResults || 0,
        resolution.actualCostMicroUsd || '0', resolution.action === 'confirm_sent' ? 1 : 0,
        JSON.stringify({ admin_resolution: resolution.action, admin_actor_user_id: actorUserId })]
    );
    await client.query(
      `INSERT INTO tomtom_intervention_events (
         pending_remote_id, actor_user_id, action, previous_status, new_status,
         evidence_type, evidence, actual_results, actual_cost_micro_usd
       ) VALUES ($1,$2,$3,'intervention',$4,$5,$6,$7,$8)`,
      [id, actorUserId, resolution.action, newStatus, resolution.evidenceType,
        resolution.evidence, resolution.actualResults, resolution.actualCostMicroUsd]
    );
    await client.query('COMMIT');
    return { ok: true, replayed: false, status: newStatus };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally { client.release(); }
}

module.exports = { listPendingTomTomInterventions, resolveTomTomIntervention, validateResolution };
