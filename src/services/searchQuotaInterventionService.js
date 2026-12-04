'use strict';

const { lockUserForUpdate } = require('./freeSearchHold');
const searchQuotaService = require('./searchQuotaService');

function getPool() { return require('../db/pool').getPool(); }

function interventionError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function validateResolution(input) {
  const body = input || {};
  const action = String(body.action || '');
  const evidenceType = String(body.evidenceType || '');
  const evidence = String(body.evidence || '').trim();
  if (!['confirm_sent', 'confirm_not_sent'].includes(action)) {
    throw interventionError('SEARCH_QUOTA_INTERVENTION_INVALID_ACTION', 'Decisão de quota inválida.');
  }
  if (!['provider_confirmation', 'request_trace', 'operator_review'].includes(evidenceType)
    || evidence.length < 20) {
    throw interventionError('SEARCH_QUOTA_INTERVENTION_EVIDENCE_REQUIRED', 'Evidência de resolução obrigatória (mínimo 20 caracteres).');
  }
  return { action, evidenceType, evidence };
}

async function listPendingSearchQuotaInterventions({ limit = 100 } = {}) {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 100));
  const { rows } = await getPool().query(
    `SELECT i.id, i.hold_id, i.user_id, i.search_id, i.reason, i.created_at,
            h.quota_type, h.period_start, h.period_end,
            h.requested_limit, h.units, h.status AS hold_status,
            s.status AS search_status
     FROM search_quota_recovery_interventions i
     JOIN search_quota_holds h ON h.id = i.hold_id
     LEFT JOIN searches s ON s.id = i.search_id
     WHERE i.status = 'open'
     ORDER BY i.created_at ASC LIMIT $1`, [safeLimit]
  );
  return rows;
}

async function resolveSearchQuotaIntervention({ id, actorUserId, input }) {
  const resolution = validateResolution(input);
  if (!actorUserId) {
    throw interventionError('SEARCH_QUOTA_INTERVENTION_ACTOR_REQUIRED', 'Operador não identificado.');
  }
  const pool = getPool();
  const client = await pool.connect();
  let transactionCommitted = false;
  try {
    const { rows: initialRows } = await client.query(
      `SELECT user_id, search_id FROM search_quota_recovery_interventions WHERE id=$1`, [id]
    );
    if (!initialRows[0]) {
      throw interventionError('SEARCH_QUOTA_INTERVENTION_NOT_FOUND', 'Intervenção de quota não encontrada.');
    }
    const { user_id: userId, search_id: searchId } = initialRows[0];
    await client.query('BEGIN');
    await lockUserForUpdate(client, userId);
    const { rows: searchRows } = await client.query(
      `SELECT user_id,status FROM searches WHERE id=$1 FOR UPDATE`, [searchId]
    );
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext($1::text), hashtext($2::text))`, [String(searchId), 'tomtom']
    );
    const { rows } = await client.query(
      `SELECT * FROM search_quota_recovery_interventions WHERE id=$1 FOR UPDATE`, [id]
    );
    const intervention = rows[0];
    if (!intervention) {
      throw interventionError('SEARCH_QUOTA_INTERVENTION_NOT_FOUND', 'Intervenção de quota não encontrada.');
    }
    if (intervention.status === 'resolved') {
      if (intervention.resolution_action !== resolution.action) {
        throw interventionError('SEARCH_QUOTA_INTERVENTION_ALREADY_RESOLVED', 'A intervenção já foi resolvida com outra decisão.');
      }
      await client.query('COMMIT');
      transactionCommitted = true;
      return { ok: true, replayed: true, status: intervention.resolution_action === 'confirm_sent' ? 'committed' : 'released' };
    }
    if (searchRows[0] && String(searchRows[0].user_id) !== String(userId)) {
      throw interventionError('SEARCH_QUOTA_INTERVENTION_SEARCH_NOT_FOUND', 'A pesquisa associada não pertence ao utilizador da intervenção.');
    }
    if (searchRows[0] && searchRows[0].status === 'running') {
      throw interventionError('SEARCH_QUOTA_INTERVENTION_SEARCH_ACTIVE', 'A pesquisa ainda está activa.');
    }
    const { rows: activeRemote } = await client.query(
      `SELECT 1 FROM pending_remote_executions
       WHERE user_id=$1 AND (search_id=$2 OR search_id IS NULL)
         AND status IN ('pending','reconciling','intervention') LIMIT 1`,
      [userId, searchId]
    );
    if (activeRemote.length) {
      throw interventionError('SEARCH_QUOTA_INTERVENTION_REMOTE_ACTIVE', 'Existe uma execução remota que deve ser reconciliada primeiro.');
    }
    const { rows: holdRows } = await client.query(
      `SELECT user_id,search_id,quota_type,period_start,period_end,status
       FROM search_quota_holds WHERE id=$1 FOR UPDATE`,
      [intervention.hold_id]
    );
    if (!holdRows[0] || String(holdRows[0].user_id) !== String(userId)
      || String(holdRows[0].search_id) !== String(searchId)
      || !['free', 'pro'].includes(holdRows[0].quota_type)
      || holdRows[0].status !== 'pending_remote'
      || (holdRows[0].quota_type === 'free'
        && (holdRows[0].period_start !== null || holdRows[0].period_end !== null))
      || (holdRows[0].quota_type === 'pro'
        && (!holdRows[0].period_start || !holdRows[0].period_end
          || new Date(holdRows[0].period_end).getTime() <= new Date(holdRows[0].period_start).getTime()))) {
      throw interventionError('SEARCH_QUOTA_INTERVENTION_INVALID_HOLD', 'A reserva comercial já não está pendente de reconciliação.');
    }

    const sent = resolution.action === 'confirm_sent';
    const transition = await searchQuotaService.resolvePendingRemoteQuota(client, { userId, searchId, sent });
    if (!sent && transition.skipped) {
      throw interventionError('SEARCH_QUOTA_INTERVENTION_INVALID_HOLD', 'A reserva comercial não pôde ser libertada.');
    }
    await client.query(
      `UPDATE search_quota_recovery_interventions SET
         status='resolved',resolution_action=$2,evidence_type=$3,evidence=$4,
         actor_user_id=$5,resolved_at=clock_timestamp(),updated_at=clock_timestamp()
       WHERE id=$1 AND status='open'`,
      [id, resolution.action, resolution.evidenceType, resolution.evidence, actorUserId]
    );
    await client.query('COMMIT');
    transactionCommitted = true;
    return { ok: true, replayed: false, status: sent ? 'committed' : 'released', units: transition.units || transition.released || 0 };
  } catch (err) {
    if (!transactionCommitted) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    throw err;
  } finally { client.release(); }
}

module.exports = {
  validateResolution,
  listPendingSearchQuotaInterventions,
  resolveSearchQuotaIntervention,
};
