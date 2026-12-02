const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const mig = fs.readFileSync(path.join(root, 'migrations/018_pro_plan_lead_quota_fx_payzeno.sql'), 'utf8');
const leadQuota = require('../src/services/leadQuotaService');
const fx = require('../src/services/fxRateService');
const payzeno = require('../src/services/payzenoService');
const quotaJs = fs.readFileSync(path.join(root, 'src/services/quotaService.js'), 'utf8');
const searchJs = fs.readFileSync(path.join(root, 'src/services/searchService.js'), 'utf8');

describe('migration 018 Pro plan and tables', () => {
  it('inserts Pro plan 1999 cents / 2500 leads', () => {
    assert.match(mig, /'Pro'/);
    assert.match(mig, /1999/);
    assert.match(mig, /2500/);
    assert.match(mig, /ON CONFLICT \(name\)/);
  });
  it('creates lead_quota_holds and fx_rates', () => {
    assert.match(mig, /CREATE TABLE IF NOT EXISTS lead_quota_holds/);
    assert.match(mig, /CREATE TABLE IF NOT EXISTS fx_rates/);
    assert.match(mig, /payment_webhook_events/);
  });
});

describe('FX conversion', () => {
  it('rounds local amount up to whole unit', () => {
    // 19.99 * 1322.8 = 26450.772 → 26443
    const r = fx.convertUsdCentsToLocal(1999, 1322.8, { minorFactor: 100 });
    assert.equal(r.majorUnits, 26443);
    assert.equal(r.minorUnits, 2644300);
  });
  it('rejects non-positive rate via conversion path', () => {
    assert.throws(() => fx.convertUsdCentsToLocal(1999, 0), /inválida|FX/i);
  });
});

describe('PayZeno method map', () => {
  it('maps methods to currencies', () => {
    assert.equal(payzeno.methodCurrency('mpesa'), 'MZN');
    assert.equal(payzeno.methodCurrency('card'), 'USD');
    assert.equal(payzeno.methodCurrency('payfast'), 'ZAR');
  });
  it('rejects unsigned webhook without secret', () => {
    const v = payzeno.verifyWebhookSignature({ rawBody: '{}', signature: 'ab', timestamp: '1', secret: '' });
    assert.equal(v.ok, false);
  });
  it('accepts valid HMAC', () => {
    const crypto = require('crypto');
    const secret = 'test-secret';
    const raw = '{"status":"completed"}';
    const ts = '123';
    const sig = crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');
    const v = payzeno.verifyWebhookSignature({ rawBody: raw, signature: sig, timestamp: ts, secret });
    assert.equal(v.ok, true);
  });
});

describe('quota integration hooks', () => {
  it('authorizeAndReserve reserves lead quota', () => {
    assert.match(quotaJs, /leadQuotaService\.reserveLeadQuota/);
    assert.match(quotaJs, /reservedLeads/);
  });
  it('searchService commits or releases lead quota', () => {
    assert.match(searchJs, /commitLeadQuota/);
    assert.match(searchJs, /releaseLeadQuota/);
  });
  it('does not normalize paid auth.limit upward to 100', () => {
    assert.match(searchJs, /Math\.min\(Number\(auth\.limit\)/);
  });
});

describe('leadQuotaService exports', () => {
  it('exports reserve/commit/release', () => {
    assert.equal(typeof leadQuota.reserveLeadQuota, 'function');
    assert.equal(typeof leadQuota.commitLeadQuota, 'function');
    assert.equal(typeof leadQuota.releaseLeadQuota, 'function');
  });
});
