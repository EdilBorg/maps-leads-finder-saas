const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

let mode = 'offline';
const rowsByBucket = new Map();
const poolPath = require.resolve('../src/db/pool');
const originalPoolModule = require.cache[poolPath];
const fakePool = {
  async query(sql, params = []) {
    if (sql.includes('DELETE FROM rate_limit_buckets')) return { rows: [] };
    if (mode === 'offline') throw Object.assign(new Error('connection unavailable password=synthetic-pass token=synthetic-token'), { code: 'ECONNREFUSED' });
    if (mode === 'schema') throw Object.assign(new Error('missing relation'), { code: '42P01' });
    const [bucketKey, floorCount, candidate, floorResetAt] = params;
    const previous = rowsByBucket.get(bucketKey);
    const count = previous ? Math.max(previous.count + 1, Number(floorCount) + 1) : Number(floorCount) + 1;
    const resetAt = floorResetAt || (previous && previous.resetAt) || candidate;
    rowsByBucket.set(bucketKey, { count, resetAt });
    return { rows: [{ hit_count: count, reset_at: resetAt }] };
  },
};
require.cache[poolPath] = {
  id: poolPath,
  filename: poolPath,
  loaded: true,
  exports: { getPool: () => fakePool },
};
const rateLimit = require('../src/middleware/rateLimit');

function invoke(middleware, req = {}) {
  const headers = {};
  const res = {
    statusCode: 200,
    setHeader(name, value) { headers[name] = value; return this; },
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return this; },
  };
  let nextError = null;
  let nextCalled = false;
  return middleware({ ip: '192.0.2.9', ...req }, res, (err) => {
    nextError = err || null;
    nextCalled = !err;
  }).then(() => ({ res, headers, nextError, nextCalled }));
}

describe('rate limit fallback', () => {
  before(() => rateLimit.resetRateLimits());
  after(() => {
    rateLimit.resetRateLimits();
    if (originalPoolModule) require.cache[poolPath] = originalPoolModule;
    else delete require.cache[poolPath];
  });

  it('uses local IP fallback only for transient PostgreSQL failures', async () => {
    mode = 'offline';
    const logArgs = [];
    const previousWarn = console.warn;
    console.warn = (...args) => logArgs.push(args.join(' '));
    let result;
    let blocked;
    try {
      result = await invoke(rateLimit.rateLimit({ windowMs: 60000, max: 1, keyFn: () => 'login:192.0.2.9' }));
      assert.equal(result.nextCalled, true);
      blocked = await invoke(rateLimit.rateLimit({ windowMs: 60000, max: 1, keyFn: () => 'login:192.0.2.9' }));
      assert.equal(blocked.res.statusCode, 429);
    } finally {
      console.warn = previousWarn;
    }
    assert.doesNotMatch(logArgs.join(' '), /synthetic-pass|synthetic-token/);
  });

  it('allows twenty login IP requests and blocks the next request', async () => {
    rateLimit.resetRateLimits();
    mode = 'online';
    const limiter = rateLimit.rateLimit({ windowMs: 15 * 60 * 1000, max: 20, keyFn: () => 'login:twenty' });
    for (let i = 0; i < 20; i++) {
      const result = await invoke(limiter);
      assert.equal(result.nextCalled, true, `request ${i + 1} should pass`);
    }
    const blocked = await invoke(limiter);
    assert.equal(blocked.res.statusCode, 429);
  });

  it('preserves an active fallback count when PostgreSQL recovers', async () => {
    rateLimit.resetRateLimits();
    mode = 'offline';
    const limiter = rateLimit.rateLimit({ windowMs: 60000, max: 10, keyFn: () => 'login:recover' });
    await invoke(limiter);
    mode = 'online';
    const recovered = await invoke(limiter);
    assert.equal(recovered.nextCalled, true);
    assert.equal(recovered.headers['X-RateLimit-Remaining'], '8');
    const next = await invoke(limiter);
    assert.equal(next.headers['X-RateLimit-Remaining'], '7');
  });

  it('does not disguise structural SQL errors as database outages', async () => {
    mode = 'schema';
    const result = await invoke(rateLimit.rateLimit({ windowMs: 60000, max: 10, keyFn: () => 'login:schema' }));
    assert.equal(result.res.statusCode, 503);
    assert.equal(result.nextCalled, false);
    assert.equal(result.res.body.error, 'Serviço temporariamente indisponível. Tente novamente.');
    mode = 'online';
  });

  it('fails closed without req.ip instead of sharing a public unknown bucket', async () => {
    const result = await invoke(rateLimit.rateLimit({ windowMs: 60000, max: 10, keyFn: () => null }));
    assert.equal(result.res.statusCode, 503);
    assert.equal(result.res.body.error.includes('temporariamente'), true);
  });

  it('expires local buckets and prunes them independently of map size', () => {
    rateLimit.resetRateLimits();
    assert.equal(rateLimit.hitMemory('expiry', 1000, 5, { now: 1000 }).count, 1);
    rateLimit.pruneMemory(2001);
    assert.equal(rateLimit.hitMemory('expiry', 1000, 5, { now: 2001 }).count, 1);
  });

  it('bounds local memory growth', () => {
    rateLimit.resetRateLimits();
    for (let i = 0; i < rateLimit.MAX_MEMORY_BUCKETS; i++) {
      rateLimit.hitMemory(`bucket-${i}`, 60000, 5);
    }
    assert.throws(() => rateLimit.hitMemory('bucket-over-cap', 60000, 5), { code: 'RATE_LIMIT_MEMORY_FULL' });
    rateLimit.resetRateLimits();
  });

  it('keeps email failures process-local and keyed with normalized HMAC email', () => {
    rateLimit.resetRateLimits();
    const key = 'person@example.com';
    const baseline = [new Date(), new Date()];
    let id = 0;
    const makeAttempt = () => ({ id: `synthetic-${++id}`, createdAt: new Date() });
    rateLimit.recordMemoryEmailFailure(key, 60000, 5, baseline, makeAttempt());
    assert.equal(rateLimit.getMemoryEmailFailures(' PERSON@example.com ').count, 3);
    for (let i = 0; i < 2; i++) rateLimit.recordMemoryEmailFailure(key, 60000, 5, [], makeAttempt());
    assert.equal(rateLimit.getMemoryEmailFailures(key).count, 5);
  });

  it('expires fallback email failures at the configured window', async () => {
    rateLimit.resetRateLimits();
    rateLimit.recordMemoryEmailFailure('expires@example.com', 10, 5, [], {
      id: 'synthetic-expires',
      createdAt: new Date(),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(rateLimit.getMemoryEmailFailures('expires@example.com'), null);
  });

  it('replays email fallback records with stable IDs and clears them only after persistence succeeds', async () => {
    rateLimit.resetRateLimits();
    const attempt = { id: '00000000-0000-4000-8000-000000000001', ip: '198.51.100.8', createdAt: new Date() };
    rateLimit.recordMemoryEmailFailure('retry@example.com', 60000, 5, 0, attempt);
    let calls = 0;
    const ids = [];
    const client = {
      async query(sql, params) {
        assert.match(sql, /ON CONFLICT \(id\) DO NOTHING/);
        calls += 1;
        if (calls === 1) throw Object.assign(new Error('temporary'), { code: 'ECONNRESET' });
        ids.push(params[0]);
        return { rows: [] };
      },
    };
    await assert.rejects(() => rateLimit.persistMemoryEmailFailures(client, 'retry@example.com'));
    assert.equal(rateLimit.getMemoryEmailFailures('retry@example.com').attempts.length, 1);
    await rateLimit.persistMemoryEmailFailures(client, 'retry@example.com');
    assert.equal(ids[0], attempt.id);
    assert.equal(await rateLimit.persistMemoryEmailFailures(client, 'retry@example.com'), 0);
    assert.equal(calls, 2);
  });
});
