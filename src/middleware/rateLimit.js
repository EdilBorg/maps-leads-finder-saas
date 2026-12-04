/**
 * PostgreSQL-backed rate limits with a bounded process-local outage fallback.
 * Memory fallback is intentionally not distributed and is lost on restart.
 */
const { getPool } = require('../db/pool');
const { emailRateKey } = require('./rateLimitKeys');
const { config } = require('../config/env');

const memoryBuckets = new Map();
const MAX_MEMORY_BUCKETS = 10000;
const CLEANUP_INTERVAL_MS = 60 * 1000;
const DB_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
let lastCleanupAt = 0;
let lastDbCleanupAt = 0;

const TRANSIENT_DB_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ENOENT', 'EAI_AGAIN',
  '57P01', '57P02', '57P03', '08000', '08003', '08006', '08001', '08004', '53300',
]);

function isTransientDbError(err) {
  return Boolean(err && TRANSIENT_DB_CODES.has(err.code));
}

function pruneMemory(now = Date.now()) {
  for (const [key, entry] of memoryBuckets) {
    if (entry.resetAt <= now) memoryBuckets.delete(key);
  }
  lastCleanupAt = now;
}

function scheduleMemoryCleanup() {
  const timer = setInterval(() => pruneMemory(), CLEANUP_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}
scheduleMemoryCleanup();

function memoryResult(entry, max) {
  return { count: entry.count, resetAt: new Date(entry.resetAt), limited: entry.count > max };
}

function hitMemory(bucketKey, windowMs, max, opts = {}) {
  const now = opts.now ?? Date.now();
  if (now - lastCleanupAt >= CLEANUP_INTERVAL_MS) pruneMemory(now);
  let entry = memoryBuckets.get(bucketKey);
  if (!entry || entry.resetAt <= now) {
    if (memoryBuckets.size >= MAX_MEMORY_BUCKETS) {
      pruneMemory(now);
      if (memoryBuckets.size >= MAX_MEMORY_BUCKETS) {
        const error = new Error('Rate limit memory capacity reached');
        error.code = 'RATE_LIMIT_MEMORY_FULL';
        throw error;
      }
    }
    entry = {
      count: Number(opts.initialCount || 0),
      resetAt: now + windowMs,
      windowMs,
      baselineAttempts: [],
      fallbackAttempts: [],
    };
    memoryBuckets.set(bucketKey, entry);
  }
  entry.count += 1;
  return memoryResult(entry, max);
}

function readMemory(bucketKey) {
  const entry = memoryBuckets.get(bucketKey);
  if (!entry || entry.resetAt <= Date.now()) {
    if (entry) memoryBuckets.delete(bucketKey);
    return null;
  }
  return { count: entry.count, resetAt: new Date(entry.resetAt) };
}

/** Atomically record a hit; fallback values carry active in-memory blocks across recovery. */
async function hitPg(bucketKey, windowMs, max, fallback = null) {
  const resetAtCandidate = new Date(Date.now() + windowMs);
  const floorCount = fallback ? fallback.count : 0;
  const floorResetAt = fallback ? fallback.resetAt : null;
  const { rows } = await getPool().query(
    `INSERT INTO rate_limit_buckets (bucket_key, hit_count, reset_at)
     VALUES ($1, GREATEST(1, $2 + 1), COALESCE($4::timestamptz, $3::timestamptz))
     ON CONFLICT (bucket_key) DO UPDATE SET
       hit_count = CASE
         WHEN rate_limit_buckets.reset_at <= NOW() THEN GREATEST(1, $2 + 1)
         ELSE GREATEST(rate_limit_buckets.hit_count + 1, $2 + 1)
       END,
       reset_at = CASE
         WHEN rate_limit_buckets.reset_at <= NOW() THEN COALESCE($4, EXCLUDED.reset_at)
         WHEN $4::timestamptz IS NOT NULL THEN GREATEST(rate_limit_buckets.reset_at, $4)
         ELSE rate_limit_buckets.reset_at
       END
     RETURNING hit_count, reset_at`,
    [bucketKey, floorCount, resetAtCandidate, floorResetAt]
  );

  const result = {
    count: Number(rows[0].hit_count),
    resetAt: new Date(rows[0].reset_at),
  };
  result.limited = result.count > max;

  const now = Date.now();
  if (now - lastDbCleanupAt >= DB_CLEANUP_INTERVAL_MS) {
    lastDbCleanupAt = now;
    getPool().query(`
      DELETE FROM rate_limit_buckets
      WHERE bucket_key IN (
        SELECT bucket_key FROM rate_limit_buckets
        WHERE reset_at < NOW() - interval '1 hour'
        ORDER BY reset_at ASC LIMIT 500
      )
    `).catch((err) => {
      console.warn('[rateLimit] expired bucket cleanup failed', err && err.code ? err.code : 'DB_ERROR');
    });
  }
  return result;
}

function unavailable(res) {
  return res.status(503).json({ error: 'Serviço temporariamente indisponível. Tente novamente.' });
}

function rateLimit({ windowMs, max, keyFn }) {
  return async function rateLimitMiddleware(req, res, next) {
    let bucketKey;
    try {
      const id = keyFn ? keyFn(req) : req.ip;
      if (typeof id !== 'string' || !id.trim()) return unavailable(res);
      bucketKey = id;
      const fallback = readMemory(bucketKey);
      let result;
      try {
        result = await hitPg(bucketKey, windowMs, max, fallback);
        if (fallback) memoryBuckets.delete(bucketKey);
      } catch (dbErr) {
        if (!isTransientDbError(dbErr)) {
          console.error('[rateLimit] PostgreSQL rate-limit schema/configuration error', dbErr && dbErr.code ? dbErr.code : 'DB_ERROR');
          return unavailable(res);
        }
        console.warn('[rateLimit] PostgreSQL unavailable; using process-local fallback', dbErr.code);
        result = hitMemory(bucketKey, windowMs, max);
      }

      res.setHeader('X-RateLimit-Limit', String(max));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - result.count)));
      if (result.limited) {
        const retry = Math.max(1, Math.ceil((result.resetAt.getTime() - Date.now()) / 1000));
        res.setHeader('Retry-After', String(retry));
        return res.status(429).json({ error: 'Demasiadas tentativas. Tente mais tarde.' });
      }
      return next();
    } catch (err) {
      if (err && err.code === 'RATE_LIMIT_MEMORY_FULL') return unavailable(res);
      return next(err);
    }
  };
}

function getMemoryEmailFailures(normalizedEmail) {
  const key = emailRateKey(normalizedEmail, config.sessionSecret);
  const current = readMemory(key);
  if (!current) return null;
  const entry = memoryBuckets.get(key);
  const windowStart = Date.now() - entry.windowMs;
  const count = entry.baselineAttempts.filter((time) => time >= windowStart).length +
    entry.fallbackAttempts.filter((attempt) => attempt.createdAt.getTime() >= windowStart).length;
  return {
    ...current,
    count,
    baselineAttempts: entry.baselineAttempts.map((time) => new Date(time)),
    attempts: entry.fallbackAttempts.slice(),
  };
}

function recordMemoryEmailFailure(
  normalizedEmail,
  windowMs = 15 * 60 * 1000,
  max = 5,
  baselineAttempts = [],
  attempt = null
) {
  const key = emailRateKey(normalizedEmail, config.sessionSecret);
  const result = hitMemory(key, windowMs, max, { initialCount: baselineAttempts.length });
  const entry = memoryBuckets.get(key);
  if (!entry.baselineAttempts.length && baselineAttempts.length) {
    entry.baselineAttempts = baselineAttempts.map((time) => new Date(time).getTime());
  }
  if (attempt && typeof attempt.id === 'string') {
    entry.fallbackAttempts.push({
      id: attempt.id,
      ip: attempt.ip || null,
      createdAt: attempt.createdAt instanceof Date ? attempt.createdAt : new Date(attempt.createdAt || Date.now()),
    });
    entry.resetAt = Date.now() + windowMs;
  }
  return result;
}

async function persistMemoryEmailFailures(client, normalizedEmail) {
  const key = emailRateKey(normalizedEmail, config.sessionSecret);
  const entry = memoryBuckets.get(key);
  if (!entry) return 0;
  if (entry.resetAt <= Date.now()) {
    memoryBuckets.delete(key);
    return 0;
  }
  const attempts = entry.fallbackAttempts.slice();
  for (const attempt of attempts) {
    await client.query(
      `INSERT INTO login_attempts (id, email_normalized, ip, success, created_at)
       VALUES ($1, $2, $3, FALSE, $4)
       ON CONFLICT (id) DO NOTHING`,
      [attempt.id, normalizedEmail, attempt.ip, attempt.createdAt]
    );
  }
  if (attempts.length) memoryBuckets.delete(key);
  return attempts.length;
}

function resetRateLimits() {
  memoryBuckets.clear();
  lastCleanupAt = Date.now();
}

async function clearPgBucket(bucketKey) {
  await getPool().query(`DELETE FROM rate_limit_buckets WHERE bucket_key = $1`, [bucketKey]);
}

module.exports = {
  rateLimit,
  resetRateLimits,
  hitPg,
  hitMemory,
  clearPgBucket,
  isTransientDbError,
  getMemoryEmailFailures,
  recordMemoryEmailFailure,
  persistMemoryEmailFailures,
  pruneMemory,
  MAX_MEMORY_BUCKETS,
};
