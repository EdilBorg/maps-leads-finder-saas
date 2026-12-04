const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const dataForSeo = require('../src/services/providers/dataForSeoProvider');

describe('DataForSEO POST recovery state', () => {
  it('reports an accepted POST as uncertain when task-id persistence fails', async () => {
    const oldFetch = global.fetch;
    const oldLogin = process.env.DATAFORSEO_LOGIN;
    const oldPassword = process.env.DATAFORSEO_PASSWORD;
    process.env.DATAFORSEO_LOGIN = 'test-login';
    process.env.DATAFORSEO_PASSWORD = 'test-password';
    let postCount = 0;
    global.fetch = async (_url, options) => {
      assert.equal(options.method, 'POST');
      postCount += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status_code: 20000,
          tasks: [{ id: 'task-accepted-123', status_code: 20100, cost: 0.01 }],
        }),
      };
    };
    try {
      const result = await dataForSeo.search({ query: 'cafes', location: 'Maputo' }, {
        onRemoteStarted: async (info) => {
          if (info.externalRunId) throw new Error('database unavailable');
        },
      });
      assert.equal(postCount, 1);
      assert.equal(result.errorCode, 'REMOTE_PERSIST_FAILED');
      assert.equal(result.requestSent, true);
      assert.equal(result.pendingRemote, true);
      assert.equal(result.metrics.apiCalls, 1);
      assert.equal(result.externalRunId, 'task-accepted-123');
    } finally {
      global.fetch = oldFetch;
      if (oldLogin == null) delete process.env.DATAFORSEO_LOGIN;
      else process.env.DATAFORSEO_LOGIN = oldLogin;
      if (oldPassword == null) delete process.env.DATAFORSEO_PASSWORD;
      else process.env.DATAFORSEO_PASSWORD = oldPassword;
    }
  });

  it('proves no send when the before-send gate fails before fetch', async () => {
    const oldFetch = global.fetch;
    const oldLogin = process.env.DATAFORSEO_LOGIN;
    const oldPassword = process.env.DATAFORSEO_PASSWORD;
    process.env.DATAFORSEO_LOGIN = 'test-login';
    process.env.DATAFORSEO_PASSWORD = 'test-password';
    let fetchCount = 0;
    global.fetch = async () => { fetchCount += 1; throw new Error('fetch must not run'); };
    try {
      const result = await dataForSeo.search({ query: 'cafes', location: 'Maputo' }, {
        onRemoteStarted: async (info) => {
          if (info.beforeSend) throw Object.assign(new Error('hold unavailable'), { code: 'CANCELLED' });
        },
      });
      assert.equal(fetchCount, 0);
      assert.equal(result.requestSent, false);
      assert.equal(result.pendingRemote, false);
      assert.equal(result.metrics.apiCalls, 0);
    } finally {
      global.fetch = oldFetch;
      if (oldLogin == null) delete process.env.DATAFORSEO_LOGIN;
      else process.env.DATAFORSEO_LOGIN = oldLogin;
      if (oldPassword == null) delete process.env.DATAFORSEO_PASSWORD;
      else process.env.DATAFORSEO_PASSWORD = oldPassword;
    }
  });
});
