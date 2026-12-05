const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

function loadBrowserModule(file, window = {}) {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const context = { window, globalThis: window, console, setTimeout, clearTimeout };
  vm.runInNewContext(source, context, { filename: file });
  return window;
}

describe('admin API client', () => {
  it('normalizes JSON errors and never retries a mutation', async () => {
    const calls = [];
    const responses = [
      { status: 200, ok: true, json: async () => ({ csrfToken: 'csrf-1' }) },
      { status: 409, ok: false, json: async () => ({ error: 'estado mudou', code: 'INTERVENTION_INVALID_STATE' }) },
    ];
    const apiModule = require('../public/admin/js/admin-api.js');
    const api = apiModule.createAdminApi({
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return responses.shift();
      },
    });

    await assert.rejects(
      api.post('/api/admin/tomtom/interventions/id/resolve', { action: 'confirm_not_sent' }),
      (error) => error.status === 409 && error.code === 'INTERVENTION_INVALID_STATE'
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[1].options.headers['X-CSRF-Token'], 'csrf-1');
    assert.equal(calls[1].options.method, 'POST');
  });

  it('preserves a successful admin response envelope', async () => {
    const apiModule = require('../public/admin/js/admin-api.js');
    const api = apiModule.createAdminApi({
      fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ ok: true, plans: [] }) }),
    });
    assert.deepEqual(await api.get('/api/admin/plans'), { ok: true, plans: [] });
  });
});

describe('admin shell contract', () => {
  it('protects the dedicated admin document with a server-side gate', () => {
    const source = fs.readFileSync(path.join(root, 'src/app.js'), 'utf8');
    assert.match(source, /function gateAdmin\s*\(/);
    assert.match(source, /req\.user\.role !== 'admin'/);
    assert.match(source, /sendFile\(path\.join\(__dirname, '..', 'public', 'admin', 'index\.html'\)\)/);
    assert.match(source, /app\.get\('\/admin\/index\.html', gateAdmin/);
  });

  it('has the dedicated route, grounded navigation, and no unsupported sections', () => {
    const html = fs.readFileSync(path.join(root, 'public/admin/index.html'), 'utf8');
    assert.match(html, /Operational Signal Room/);
    assert.match(html, /data-route="overview"/);
    assert.match(html, /data-route="interventions"/);
    assert.match(html, /data-route="plans"/);
    assert.match(html, /data-route="pricing"/);
    assert.match(html, /data-route="tomtom-quota"/);
    assert.doesNotMatch(html, /data-route="users"|data-route="payments"|data-route="audit"/);
  });

  it('loads only real admin endpoint families and documents unsupported metrics', () => {
    const source = fs.readFileSync(path.join(root, 'public/admin/js/admin-app.js'), 'utf8');
    assert.match(source, /\/api\/admin\/tomtom\/interventions/);
    assert.match(source, /\/api\/admin\/search-quota\/interventions/);
    assert.match(source, /\/api\/admin\/plans/);
    assert.match(source, /\/api\/admin\/pricing/);
    assert.match(source, /\/api\/admin\/settings\/tomtom-quota/);
    assert.match(source, /não está disponível|não exposto/i);
    assert.match(source, /renderInterventionSource/);
    assert.match(source, /resolution-refresh/);
    assert.match(source, /setAttribute\('inert'/);
    assert.doesNotMatch(source, /\/api\/admin\/users|\/api\/admin\/overview|revenue|convers/i);
  });
});

describe('admin accessibility contract', () => {
  it('declares landmarks, live status, dialog semantics, and reduced motion', () => {
    const html = fs.readFileSync(path.join(root, 'public/admin/index.html'), 'utf8');
    const css = fs.readFileSync(path.join(root, 'public/admin/css/admin.css'), 'utf8');
    assert.match(html, /aria-label="Navegação administrativa"/);
    assert.match(html, /role="status"/);
    assert.match(html, /role="dialog"/);
    assert.match(css, /prefers-reduced-motion/);
  });
});

