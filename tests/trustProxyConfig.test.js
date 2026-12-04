const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const configPath = require.resolve('../src/config/env');

function loadTrustHops(value) {
  const previous = process.env.TRUST_PROXY_HOPS;
  if (value === undefined) delete process.env.TRUST_PROXY_HOPS;
  else process.env.TRUST_PROXY_HOPS = value;
  delete require.cache[configPath];
  try {
    return require('../src/config/env').config.trustProxyHops;
  } finally {
    if (previous === undefined) delete process.env.TRUST_PROXY_HOPS;
    else process.env.TRUST_PROXY_HOPS = previous;
    delete require.cache[configPath];
  }
}

describe('TRUST_PROXY_HOPS validation', () => {
  it('rejects malformed, negative, fractional, and unsafe values instead of silently trusting zero', () => {
    for (const value of ['1proxy', '-1', '1.5', '9007199254740992']) {
      assert.throws(
        () => loadTrustHops(value),
        /TRUST_PROXY_HOPS must be a non-negative integer/,
        `expected ${value} to be rejected`
      );
    }
  });

  it('accepts zero as the safe default and a valid non-negative hop count', () => {
    assert.equal(loadTrustHops(undefined), 0);
    for (const [value, expected] of [['0', 0], ['2', 2]]) {
      assert.equal(loadTrustHops(value), expected);
    }
  });
});
