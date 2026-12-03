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
  let transactionCommitted = false;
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
      transactionCommitted = true;
      return { ok: true, replayed: true, status: existing.rows[0].new_status };
    }
    if (row.status !== 'intervention') {
      const err = new Error('A intervenção já não está num estado resolúvel.'); err.code = 'INTERVENTION_INVALID_STATE'; throw err;
    }

    const metadata = row.metadata || {};
    const { rows: commercialRows } = await client.query(
      `SELECT quota_type,status FROM search_quota_holds
       WHERE user_id=$1 AND search_id=$2 FOR UPDATE`, [row.user_id, row.search_id]
    );
    const { rows: searchRows } = await client.query(
      `SELECT filters FROM searches WHERE id=$1 AND user_id=$2 FOR UPDATE`, [row.search_id, row.user_id]
    );
    let filters = searchRows[0] && searchRows[0].filters;
    if (typeof filters === 'string') {
      try { filters = JSON.parse(filters); } catch (_) { filters = {}; }
    }
    if (!filters || typeof filters !== 'object') filters = {};
    const savedFinancial = (Array.isArray(filters.reservations) ? filters.reservations : [])
      .find((entry) => entry && entry.code === 'tomtom' && entry.reserve);
    const financialRequired = (commercialRows[0] && commercialRows[0].quota_type === 'pro')
      || Number(row.reserved_results) > 0 || Number(row.reserved_api_calls) > 0
      || BigInt(String(row.reserved_cost_micro_usd || 0)) > 0n;
    const financialProof = await providerUsageService.getSearchReservationProof(client, {
      userId: row.user_id, searchId: row.search_id, providerCode: 'tomtom',
      required: financialRequired,
      expected: savedFinancial ? savedFinancial.reserve
        : (metadata.financial_identity === 'verified' && row.period_start ? {
        periodStart: row.period_start,
        reservedResults: row.reserved_results,
        reservedCostMicroUsd: row.reserved_cost_micro_usd,
        reservedApiCalls: row.reserved_api_calls,
      } : null),
    });
    if (!commercialRows[0] || commercialRows[0].status !== 'pending_remote') {
      financialProof.ok = false;
      financialProof.status = 'unverified';
      financialProof.reason = 'commercial_quota_hold_not_pending_remote';
    }
    const savedGlobal = metadata.global || filters.globalTomTom
      || ((Array.isArray(filters.reservations) ? filters.reservations : [])
        .find((entry) => entry && entry.code === 'tomtom' && entry.reserve)?.reserve?.global)
      || null;
    const globalRequired = savedGlobal && savedGlobal.unlimited === true
      ? false
      : !!(savedGlobal || (Array.isArray(filters.allowedProviders) && filters.allowedProviders.includes('tomtom')));
    const globalProof = await providerUsageService.getGlobalTomTomReservationProof(client, {
      userId: row.user_id, searchId: row.search_id,
      required: globalRequired, expected: savedGlobal,
    });

    let integrityFailure = !financialProof.ok ? {
      field: 'financial_identity', reason: financialProof.reason || 'financial_identity_unverified',
    } : (!globalProof.ok ? {
      field: 'global_identity', reason: globalProof.reason || 'global_identity_unverified',
    } : null);
    if (metadata.financial_identity === 'unverified' && financialProof.status !== 'verified') {
      integrityFailure ||= { field: 'financial_identity', reason: metadata.financial_identity_reason || 'financial_identity_unverified' };
    }
    if (metadata.global_identity === 'unverified' && globalProof.status !== 'verified') {
      integrityFailure ||= { field: 'global_identity', reason: metadata.global_identity_reason || 'global_identity_unverified' };
    }
    if (integrityFailure) {
      const errCode = integrityFailure.field === 'financial_identity'
        ? 'TOMTOM_FINANCIAL_IDENTITY_UNVERIFIED' : 'TOMTOM_GLOBAL_IDENTITY_UNVERIFIED';
      await client.query(
        `UPDATE pending_remote_executions SET
           metadata=COALESCE(metadata,'{}'::jsonb) || $2::jsonb,
           last_error=$3, updated_at=clock_timestamp()
         WHERE id=$1 AND status='intervention'`,
        [id, JSON.stringify({ [integrityFailure.field]: 'unverified', [`${integrityFailure.field}_reason`]: integrityFailure.reason }),
          `quota_integrity_unverified:${integrityFailure.field}:${integrityFailure.reason}`]
      );
      await client.query('COMMIT');
      transactionCommitted = true;
      const err = new Error(`Resolução bloqueada: ${integrityFailure.field} não pôde ser comprovada.`);
      err.code = errCode;
      throw err;
    }

    const financialReserve = financialProof.status === 'verified' ? financialProof.reservation : null;
    const globalReserve = globalProof.status === 'verified' ? globalProof.reservation : null;
    if (financialReserve) {
      await client.query(
        `UPDATE pending_remote_executions SET period_start=$2,
           reserved_results=$3,reserved_cost_micro_usd=$4,reserved_api_calls=$5,
           unit_cost_micro_usd=$6,fixed_execution_cost_micro_usd=$7,
           include_fixed_cost=$8,pricing_version=$9,
           metadata=COALESCE(metadata,'{}'::jsonb) || '{"financial_identity":"verified"}'::jsonb,
           updated_at=clock_timestamp()
         WHERE id=$1 AND status='intervention'`,
        [id, financialReserve.periodStart, financialReserve.reservedResults,
          financialReserve.reservedCostMicroUsd, financialReserve.reservedApiCalls,
          financialReserve.unitCostMicroUsd, financialReserve.fixedExecutionCostMicroUsd,
          financialReserve.includeFixedCost, financialReserve.pricingVersion]
      );
      row.period_start = financialReserve.periodStart;
      row.reserved_results = financialReserve.reservedResults;
      row.reserved_cost_micro_usd = financialReserve.reservedCostMicroUsd;
      row.reserved_api_calls = financialReserve.reservedApiCalls;
      row.unit_cost_micro_usd = financialReserve.unitCostMicroUsd;
      row.fixed_execution_cost_micro_usd = financialReserve.fixedExecutionCostMicroUsd;
      row.include_fixed_cost = financialReserve.includeFixedCost;
    } else {
      await client.query(
        `UPDATE pending_remote_executions SET period_start=NULL,
           reserved_results=0,reserved_cost_micro_usd=0,reserved_api_calls=0,
           metadata=COALESCE(metadata,'{}'::jsonb) || '{"financial_identity":"not_applicable"}'::jsonb,
           updated_at=clock_timestamp()
         WHERE id=$1 AND status='intervention'`, [id]
      );
      row.period_start = null;
      row.reserved_results = 0;
      row.reserved_cost_micro_usd = '0';
      row.reserved_api_calls = 0;
    }
    if (globalReserve) {
      metadata.global = globalReserve;
      metadata.global_identity = 'verified';
    } else {
      metadata.global = globalProof.status === 'not_applicable' ? { unlimited: true, reservedCalls: 0 } : null;
      metadata.global_identity = 'not_applicable';
    }
    await client.query(
      `UPDATE pending_remote_executions SET metadata=COALESCE(metadata,'{}'::jsonb) || $2::jsonb,
         updated_at=clock_timestamp() WHERE id=$1 AND status='intervention'`,
      [id, JSON.stringify({ global: metadata.global, global_identity: metadata.global_identity })]
    );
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
    transactionCommitted = true;
    return { ok: true, replayed: false, status: newStatus };
  } catch (err) {
    if (!transactionCommitted) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    throw err;
  } finally { client.release(); }
}

module.exports = { listPendingTomTomInterventions, resolveTomTomIntervention, validateResolution };
