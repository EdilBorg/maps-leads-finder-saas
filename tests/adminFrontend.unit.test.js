const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const vm = require('node:vm');
const { quotaLabel, renderOverviewSignals } = require('../public/admin/js/admin-presenters.js');
const { applyRouteTitle } = require('../public/admin/js/admin-route.js');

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
    assert.match(source, /dialogTools\.openDialog/);
    assert.doesNotMatch(source, /\/api\/admin\/users|\/api\/admin\/overview|revenue|convers/i);
  });

  it('renders the real TomTom quota contract without collapsing zero or invalid data', () => {
    assert.deepEqual(quotaLabel({ maxCallsPerPeriod: null, periodDays: 30 }), { value: 'Ilimitada', detail: 'Período: 30 dias' });
    assert.deepEqual(quotaLabel({ maxCallsPerPeriod: 0, periodDays: 7 }), { value: '0', detail: 'Período de 7 dias' });
    assert.deepEqual(quotaLabel({ maxCallsPerPeriod: 5000, periodDays: 14 }), { value: '5000', detail: 'Período de 14 dias' });
    assert.deepEqual(quotaLabel({ maxCallsPerPeriod: 0, periodDays: 30, invalidConfig: true }), { value: 'Configuração inválida', detail: 'A quota foi rejeitada por configuração inválida.' });
    assert.deepEqual(quotaLabel({ maxCallsPerPeriod: 0, periodDays: 30, configError: true }), { value: 'Erro de consulta', detail: 'Não foi possível consultar a configuração da quota.' });
    assert.deepEqual(quotaLabel({ maxCallsPerPeriod: 5000, periodDays: null, periodMode: 'calendar_month_utc' }), { value: '5000', detail: 'Mês civil UTC' });
    assert.deepEqual(quotaLabel({ maxCallsPerPeriod: 5000, periodDays: 30, periodMode: 'fixed_days' }), { value: '5000', detail: 'Período de 30 dias' });
    assert.deepEqual(quotaLabel(null), { value: '—', detail: 'Configuração indisponível' });
    assert.deepEqual(quotaLabel({}), { value: '—', detail: 'Configuração indisponível' });
    assert.deepEqual(quotaLabel({ maxCallsPerPeriod: '5000', periodDays: 30 }), { value: '—', detail: 'Configuração indisponível' });
    assert.equal(renderOverviewSignals({ quota: { maxCallsPerPeriod: 0, periodDays: 7 } }).includes('<strong>0</strong>'), true);
  });

  it('keeps one real h1 and valid accessible section references', () => {
    const html = fs.readFileSync(path.join(root, 'public/admin/index.html'), 'utf8');
    assert.equal((html.match(/<h1\b/g) || []).length, 1);
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
    for (const match of html.matchAll(/aria-labelledby="([^"]+)"/g)) assert.equal(ids.has(match[1]), true, match[1]);
    assert.match(html, /id="admin-route-title"/);
    const app = fs.readFileSync(path.join(root, 'public/admin/js/admin-app.js'), 'utf8');
    assert.match(app, /routeTools\.applyRouteTitle/);
  });

  it('updates the accessible h1, topbar title, and document title together on navigation', () => {
    const elements = { 'admin-page-title': {}, 'admin-route-title': {} };
    const documentRef = { title: '', getElementById: (id) => elements[id] };
    applyRouteTitle(documentRef, 'interventions');
    assert.equal(elements['admin-page-title'].textContent, 'Interventions');
    assert.equal(elements['admin-route-title'].textContent, 'Interventions');
    assert.equal(documentRef.title, 'Interventions · Mapleads Admin');
  });
});

describe('admin focus behavior', () => {
  it('wraps Tab and Shift+Tab within the inspector focusables', () => {
    const focusTrap = require('../public/admin/js/admin-dialog.js');
    const first = { focus: () => { first.focused = true; } };
    const last = { focus: () => { last.focused = true; } };
    const container = { querySelectorAll: () => [first, last] };
    const forward = { key: 'Tab', shiftKey: false, preventDefault: () => { forward.prevented = true; }, target: last };
    focusTrap.handleDialogKeydown(forward, container, () => {});
    assert.equal(forward.prevented, true);
    assert.equal(first.focused, true);
    const backward = { key: 'Tab', shiftKey: true, preventDefault: () => { backward.prevented = true; }, target: first };
    focusTrap.handleDialogKeydown(backward, container, () => {});
    assert.equal(backward.prevented, true);
    assert.equal(last.focused, true);
  });

  it('opens with focus, makes the background inert, and restores focus on close', () => {
    const focusTrap = require('../public/admin/js/admin-dialog.js');
    const container = { hidden: true };
    const background = { setAttribute: (name, value) => { background[name] = value; }, removeAttribute: (name) => { delete background[name]; } };
    const opener = { focus: () => { opener.focused = true; } };
    const closeButton = { focus: () => { closeButton.focused = true; } };
    const returned = focusTrap.openDialog({ container, background, focusTarget: closeButton, activeElement: opener });
    assert.equal(container.hidden, false);
    assert.equal(background.inert, '');
    assert.equal(closeButton.focused, true);
    focusTrap.closeDialog({ container, background, returnFocus: returned });
    assert.equal(container.hidden, true);
    assert.equal(background.inert, undefined);
    assert.equal(opener.focused, true);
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

