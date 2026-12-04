const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const quota = require('../src/services/searchQuotaService');

describe('commercial search unit formula', () => {
  it('prices 100, 200, and 300 requested results at one unit', () => {
    for (const limit of [100, 200, 300]) assert.equal(quota.calculateSearchUnits(limit), 1);
  });

  it('prices 400 and 500 requested results at two units', () => {
    for (const limit of [400, 500]) assert.equal(quota.calculateSearchUnits(limit), 2);
  });

  it('rejects unsupported requested limits before touching a transaction', async () => {
    for (const limit of [0, 99, 301, 501, NaN]) {
      assert.throws(() => quota.validateSearchLimit(limit), { code: 'VALIDATION' });
      await assert.rejects(quota.reserveSearchQuota(null, { userId: 'u', searchId: 's', requestedLimit: limit }), { code: 'VALIDATION' });
    }
  });
});
