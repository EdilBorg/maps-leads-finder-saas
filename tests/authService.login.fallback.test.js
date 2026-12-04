const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const modulePaths = [
  require.resolve('../src/db/pool'),
  require.resolve('../src/middleware/rateLimit'),
  require.resolve('../src/utils/crypto'),
  require.resolve('../src/services/authService'),
];
const previousModules = new Map(modulePaths.map((id) => [id, require.cache[id]]));
let memoryFailures = null;
let failAttemptInsert = true;
let poolLookups = 0;
let releaseCount = 0;
let persistedFallbackAttempts = 0;
let precheckRows = null;
let precheckBoundaryRows = false;
let verifyPasswordCalls = 0;

const fakeClient = {
  async query(sql) {
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
    if (sql.includes('SELECT created_at FROM login_attempts')) {
      return { rows: Array.from({ length: 4 + persistedFallbackAttempts }, () => ({ created_at: new Date() })) };
    }
    if (sql.includes('INSERT INTO login_attempts')) {
      if (failAttemptInsert) throw Object.assign(new Error('synthetic transient failure'), { code: 'ECONNRESET' });
      return { rows: [] };
    }
    if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] };
    throw new Error('Unexpected fake client query');
  },
  release(err) {
    assert.equal(err, undefined);
    releaseCount += 1;
  },
};

const fakePool = {
  async query(sql, params = []) {
    poolLookups += 1;
    if (sql.includes('SELECT * FROM users')) return { rows: [] };
    if (sql.includes('SELECT created_at FROM login_attempts')) {
      const since = params[1];
      const rows = precheckBoundaryRows
        ? Array.from({ length: 5 }, () => ({ created_at: since }))
        : (precheckRows || []).filter((row) => new Date(row.created_at) >= since);
      return { rows: rows.slice(0, params[2] || 5) };
    }
    throw new Error('Unexpected fake pool query');
  },
  async connect() { return fakeClient; },
};

function installMock(id, exports) {
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

describe('auth login memory fallback', () => {
  let authService;
  before(() => {
    installMock(modulePaths[0], { getPool: () => fakePool });
    installMock(modulePaths[1], {
      getMemoryEmailFailures: () => memoryFailures,
      recordMemoryEmailFailure(email, windowMs, max, baselineAttempts) {
        assert.equal(email, 'person@example.com');
        assert.equal(windowMs, 15 * 60 * 1000);
        assert.equal(max, 5);
        assert.equal(baselineAttempts.length, 4);
        memoryFailures = {
          count: baselineAttempts.length + 1,
          resetAt: new Date(Date.now() + windowMs),
          baselineAttempts,
          attempts: [{ id: 'synthetic-attempt', ip: null, createdAt: new Date() }],
        };
      },
      async persistMemoryEmailFailures() {
        persistedFallbackAttempts += memoryFailures ? memoryFailures.attempts.length : 0;
        memoryFailures = null;
      },
      isTransientDbError: (err) => err && err.code === 'ECONNRESET',
    });
    installMock(modulePaths[2], {
      normalizeEmail: (email) => String(email || '').trim().toLowerCase(),
      isValidEmail: (email) => typeof email === 'string' && email.includes('@'),
      isValidPassword: () => true,
      hashPassword: async () => 'hash',
      verifyPassword: async () => { verifyPasswordCalls += 1; return false; },
      generateToken: () => 'synthetic-token',
      hashToken: () => 'synthetic-hash',
    });
    authService = require('../src/services/authService');
  });

  after(() => {
    for (const id of modulePaths) {
      const previous = previousModules.get(id);
      if (previous) require.cache[id] = previous;
      else delete require.cache[id];
    }
  });

  it('falls back to an HMAC-backed process counter when recording a verified failure hits a transient DB error', async () => {
    memoryFailures = null;
    failAttemptInsert = true;
    poolLookups = 0;
    releaseCount = 0;
    persistedFallbackAttempts = 0;
    const result = await authService.login({ email: ' Person@Example.com ', password: 'incorrect-password' });
    assert.deepEqual(result, { ok: false, code: 'INVALID_CREDENTIALS' });
    assert.equal(memoryFailures.count, 5);
    assert.equal(releaseCount, 1);
  });

  it('blocks at five failures and fails closed when PostgreSQL cannot validate credentials', async () => {
    verifyPasswordCalls = 0;
    const limited = await authService.login({ email: 'person@example.com', password: 'incorrect-password' });
    assert.deepEqual(limited, { ok: false, code: 'RATE_LIMITED' });
    assert.equal(verifyPasswordCalls, 0, 'pending memory failures block before Argon2 after reconciliation');
    assert.equal(persistedFallbackAttempts, 1, 'fallback attempt was reconciled before the memory block');

    memoryFailures = null;
    fakePool.query = async () => {
      throw Object.assign(new Error('database unavailable'), { code: 'ECONNREFUSED' });
    };
    const unavailable = await authService.login({ email: 'person@example.com', password: 'anything' });
    assert.deepEqual(unavailable, { ok: false, code: 'AUTH_UNAVAILABLE' });
  });

  it('blocks on five recent PostgreSQL failures before running Argon2', async () => {
    memoryFailures = null;
    fakePool.query = async (sql) => {
      if (sql.includes('SELECT created_at FROM login_attempts')) return { rows: precheckRows || [] };
      if (sql.includes('SELECT * FROM users')) return { rows: [] };
      throw new Error('Unexpected fake pool query');
    };
    precheckRows = Array.from({ length: 5 }, () => ({ created_at: new Date() }));
    verifyPasswordCalls = 0;
    const result = await authService.login({ email: 'person@example.com', password: 'incorrect-password' });
    assert.deepEqual(result, { ok: false, code: 'RATE_LIMITED' });
    assert.equal(verifyPasswordCalls, 0);
    precheckRows = null;
  });

  it('does not count failures older than the 15-minute window and includes the exact boundary', async () => {
    fakePool.query = async (sql, params = []) => {
      if (sql.includes('SELECT created_at FROM login_attempts')) {
        const since = params[1];
        const rows = precheckBoundaryRows
          ? Array.from({ length: 5 }, () => ({ created_at: since }))
          : (precheckRows || []).filter((row) => new Date(row.created_at) >= since);
        return { rows: rows.slice(0, params[2]) };
      }
      if (sql.includes('SELECT * FROM users')) return { rows: [] };
      throw new Error('Unexpected fake pool query');
    };
    memoryFailures = null;
    persistedFallbackAttempts = 0;
    precheckBoundaryRows = false;
    precheckRows = Array.from({ length: 5 }, () => ({ created_at: new Date(Date.now() - 15 * 60 * 1000 - 1000) }));
    verifyPasswordCalls = 0;
    const expired = await authService.login({ email: 'person@example.com', password: 'wrong' });
    assert.deepEqual(expired, { ok: false, code: 'INVALID_CREDENTIALS' });
    assert.equal(verifyPasswordCalls, 1);

    precheckBoundaryRows = true;
    verifyPasswordCalls = 0;
    const boundary = await authService.login({ email: 'person@example.com', password: 'wrong' });
    assert.deepEqual(boundary, { ok: false, code: 'RATE_LIMITED' });
    assert.equal(verifyPasswordCalls, 0);
    precheckBoundaryRows = false;
    precheckRows = null;
  });
});
