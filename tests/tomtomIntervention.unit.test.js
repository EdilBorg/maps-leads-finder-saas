const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { validateResolution } = require('../src/services/tomtomInterventionService');

describe('TomTom intervention validation', () => {
  it('rejects an unsupported action and missing evidence', () => {
    assert.throws(() => validateResolution({ action: 'release' }), { code: 'INTERVENTION_INVALID_ACTION' });
    assert.throws(() => validateResolution({ action: 'confirm_not_sent', evidence: 'too short' }), { code: 'INTERVENTION_EVIDENCE_REQUIRED' });
  });

  it('requires explicit actual results and micro-USD cost to confirm a sent request', () => {
    const base = { action: 'confirm_sent', evidenceType: 'provider_confirmation', evidence: 'Provider support confirmed the Discover request outcome.' };
    assert.throws(() => validateResolution(base), { code: 'INTERVENTION_METRICS_REQUIRED' });
    assert.deepEqual(validateResolution({ ...base, actualResults: 0, actualCostMicroUsd: '0' }), {
      action: 'confirm_sent', evidenceType: 'provider_confirmation', evidence: base.evidence,
      actualResults: 0, actualCostMicroUsd: '0',
    });
  });

  it('accepts release evidence only as an explicit confirm-not-sent decision', () => {
    assert.equal(validateResolution({
      action: 'confirm_not_sent', evidenceType: 'request_trace',
      evidence: 'Gateway trace proves the HTTP request was not issued.',
    }).action, 'confirm_not_sent');
  });
});
