const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const dataForSeo = require('../src/services/providers/dataForSeoProvider');

describe('DataForSEO fixed internal depth', () => {
  it('always normalizes depth to 700 regardless of customer limit', () => {
    for (const requestedLimit of [100, 200, 300, 400, 500, 1, 999, undefined]) {
      assert.equal(dataForSeo.normalizeDepth(requestedLimit), 700);
      assert.equal(dataForSeo.buildTaskPayload({
        query: 'cafes', location: 'Maputo', limit: requestedLimit,
      }).depth, 700);
    }
  });
});
