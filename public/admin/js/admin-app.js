(function initAdminApp(root) {
  const api = root.MapleadsAdminApi.createAdminApi();
  const ui = root.MapleadsAdminComponents;
    const state = { route: '', selected: null, inspectorReturnFocus: null, interventions: [], loaded: {} };
  const $ = (selector, scope = document) => scope.querySelector(selector);
  const $$ = (selector, scope = document) => Array.from(scope.querySelectorAll(selector));

  function setStatus(message, kind = 'info') {
    const region = $('#admin-status');
    if (!region) return;
    region.textContent = message || '';
    region.dataset.kind = kind;
  }

  function setPanel(id, html) { const element = document.getElementById(id); if (element) element.innerHTML = html; }

  function routeTitle(route) {
    return ({ overview: 'Overview operacional', interventions: 'Interventions', plans: 'Plans & limits', pricing: 'Provider pricing', 'tomtom-quota': 'TomTom quota' })[route] || 'Overview operacional';
  }

  function setActiveRoute(route) {
    const nextRoute = ['overview', 'interventions', 'plans', 'pricing', 'tomtom-quota'].includes(route) ? route : 'overview';
    state.route = nextRoute;
    $$('.admin-nav-item').forEach((item) => {
      const active = item.dataset.route === nextRoute;
      item.classList.toggle('is-active', active);
      if (active) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current');
    });
    $$('.admin-view').forEach((view) => { view.hidden = view.dataset.view !== nextRoute; });
    const heading = $('#admin-page-title');
    if (heading) { heading.textContent = routeTitle(nextRoute); heading.focus({ preventScroll: true }); }
    document.title = `${routeTitle(nextRoute)} · Mapleads Admin`;
    if (!state.loaded[nextRoute]) loadRoute(nextRoute);
  }

  function openInspector(item) {
    if (!item) return;
    state.selected = item;
    state.inspectorReturnFocus = document.activeElement;
    const drawer = $('#admin-inspector');
    const body = $('#admin-inspector-body');
    if (!drawer || !body) return;
    const provider = item.type === 'tomtom' ? 'TomTom' : 'Quota de pesquisa';
    body.innerHTML = `<dl class="admin-detail-list">
      <div><dt>Tipo</dt><dd>${ui.escapeHtml(provider)}</dd></div>
      <div><dt>Estado</dt><dd>${ui.statusMarkup(item.status || 'intervention')}</dd></div>
      <div><dt>Intervenção</dt><dd class="admin-mono" title="${ui.escapeHtml(item.id)}">${ui.escapeHtml(item.id || '—')}</dd></div>
      <div><dt>Utilizador</dt><dd class="admin-mono" title="${ui.escapeHtml(item.user_id)}">${ui.escapeHtml(item.user_id || '—')}</dd></div>
      <div><dt>Pesquisa</dt><dd class="admin-mono" title="${ui.escapeHtml(item.search_id)}">${ui.escapeHtml(item.search_id || '—')}</dd></div>
      <div><dt>Motivo</dt><dd>${ui.escapeHtml(item.reason || item.last_error || 'A aguardar evidência operacional.')}</dd></div>
      <div><dt>Criada</dt><dd>${ui.escapeHtml(ui.formatDate(item.created_at))}</dd></div>
    </dl>`;
    drawer.hidden = false;
    $('.admin-shell')?.setAttribute('inert', '');
    $('#admin-inspector-close')?.focus();
  }

  function closeInspector() {
    const drawer = $('#admin-inspector');
    if (drawer) drawer.hidden = true;
    $('.admin-shell')?.removeAttribute('inert');
    state.selected = null;
    if (state.inspectorReturnFocus && typeof state.inspectorReturnFocus.focus === 'function') state.inspectorReturnFocus.focus();
    state.inspectorReturnFocus = null;
  }

  function openResolution(item) {
    state.selected = item;
    const dialog = $('#resolution-dialog');
    const form = $('#resolution-form');
    const title = $('#resolution-title');
    const metrics = $('#tomtom-metrics');
    if (!dialog || !form) return;
    form.reset();
    form.dataset.type = item.type;
    form.dataset.id = item.id;
    title.textContent = item.type === 'tomtom' ? 'Resolver intervenção TomTom' : 'Resolver intervenção de quota';
    metrics.hidden = item.type !== 'tomtom';
    dialog.showModal();
  }

  function renderInterventionRows(items) {
    return items.map((item) => `<tr>
      <td><button type="button" class="admin-row-link" data-inspect-id="${ui.escapeHtml(item.id)}">${ui.escapeHtml(item.type === 'tomtom' ? 'TomTom' : 'Quota de pesquisa')}</button></td>
      <td>${ui.statusMarkup(item.status || 'intervention')}</td>
      <td class="admin-mono admin-truncate" title="${ui.escapeHtml(item.search_id || item.hold_id)}">${ui.escapeHtml(item.search_id || item.hold_id || '—')}</td>
      <td class="admin-truncate" title="${ui.escapeHtml(item.reason || item.last_error)}">${ui.escapeHtml(item.reason || item.last_error || '—')}</td>
      <td>${ui.escapeHtml(ui.formatDate(item.created_at))}</td>
      <td><button type="button" class="admin-button admin-button-small" data-resolve-id="${ui.escapeHtml(item.id)}">Resolver</button></td>
    </tr>`);
  }

  function renderQueue(items) {
    state.interventions = items;
    const rows = renderInterventionRows(items);
    setPanel('intervention-queue', ui.tableShell({
      caption: 'Intervenções pendentes',
      headers: ['Tipo', 'Estado', 'Referência', 'Motivo', 'Criada', 'Ação'],
      rows,
      empty: 'Não existem intervenções pendentes.',
    }));
    $$('[data-inspect-id]').forEach((button) => button.addEventListener('click', () => openInspector(items.find((item) => item.id === button.dataset.inspectId))));
    $$('[data-resolve-id]').forEach((button) => button.addEventListener('click', () => openResolution(items.find((item) => item.id === button.dataset.resolveId))));
  }

  function renderInterventionSource(type, items, error) {
    const title = type === 'tomtom' ? 'TomTom' : 'Quota de pesquisa';
    const detail = error ? ui.inlineState('error', `${title}: dados indisponíveis`, error.message || 'A fila não respondeu.') : ui.tableShell({
      caption: `${title}: intervenções pendentes`,
      headers: ['Tipo', 'Estado', 'Referência', 'Motivo', 'Criada', 'Ação'],
      rows: renderInterventionRows(items),
      empty: `${title}: não existem intervenções pendentes.`,
    });
    return `<section class="admin-source-queue"><h3>${ui.escapeHtml(title)}</h3>${detail}</section>`;
  }

  async function loadInterventions({ silent = false } = {}) {
    if (!silent) setPanel('intervention-queue', ui.inlineState('loading', 'A carregar intervenções…', 'A consultar as filas operacionais.'));
    const results = await Promise.allSettled([
      api.get('/api/admin/tomtom/interventions?limit=200'),
      api.get('/api/admin/search-quota/interventions?limit=200'),
    ]);
    const items = [];
    const errors = [];
    const byType = { tomtom: [], searchQuota: [] };
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        const key = index === 0 ? 'tomtom' : 'searchQuota';
        (result.value.interventions || []).forEach((item) => { const value = { ...item, type: key }; items.push(value); byType[key].push(value); });
      } else { errors.push(result.reason); byType[index === 0 ? 'tomtom' : 'searchQuota'].error = result.reason; }
    });
    setPanel('intervention-queue', `${renderInterventionSource('tomtom', byType.tomtom, byType.tomtom.error)}${renderInterventionSource('searchQuota', byType.searchQuota, byType.searchQuota.error)}`);
    $$('[data-inspect-id]').forEach((button) => button.addEventListener('click', () => openInspector(items.find((item) => item.id === button.dataset.inspectId))));
    $$('[data-resolve-id]').forEach((button) => button.addEventListener('click', () => openResolution(items.find((item) => item.id === button.dataset.resolveId))));
    state.loaded.interventions = true;
    if (errors.length) setStatus('Uma das filas não respondeu. Os dados disponíveis continuam visíveis.', 'warning');
    else setStatus(items.length ? `${items.length} intervenção(ões) pendente(s).` : 'Nenhuma intervenção pendente.', 'info');
  }

  async function loadOverview() {
    setPanel('overview-queue', ui.inlineState('loading', 'A carregar sinais operacionais…', 'As filas são consultadas separadamente.'));
    const results = await Promise.allSettled([
      api.get('/api/admin/tomtom/interventions?limit=200'),
      api.get('/api/admin/search-quota/interventions?limit=200'),
      api.get('/api/admin/plans'),
      api.get('/api/admin/settings/tomtom-quota'),
    ]);
    const items = [];
    const byType = { tomtom: [], searchQuota: [] };
    const errors = [];
    results.slice(0, 2).forEach((result, index) => {
      const type = index === 0 ? 'tomtom' : 'searchQuota';
      if (result.status === 'fulfilled') (result.value.interventions || []).forEach((item) => { const value = { ...item, type }; items.push(value); byType[type].push(value); });
      else { errors.push(result.reason); byType[type].error = result.reason; }
    });
    renderOverviewSummary(results);
    setPanel('overview-queue', `${renderInterventionSource('tomtom', byType.tomtom, byType.tomtom.error)}${renderInterventionSource('searchQuota', byType.searchQuota, byType.searchQuota.error)}`);
    $$('#overview-queue [data-inspect-id]').forEach((button) => button.addEventListener('click', () => openInspector(items.find((item) => item.id === button.dataset.inspectId))));
    $$('#overview-queue [data-resolve-id]').forEach((button) => button.addEventListener('click', () => openResolution(items.find((item) => item.id === button.dataset.resolveId))));
    state.loaded.overview = true;
    if (errors.length) setStatus('Uma ou mais filas não responderam. O estado de cada origem está indicado abaixo.', 'warning');
  }

  function renderOverviewSummary(results) {
    const plans = results[2].status === 'fulfilled' ? (results[2].value.plans || []) : null;
    const quota = results[3].status === 'fulfilled' ? (results[3].value.config || results[3].value) : null;
    setPanel('overview-signals', `<div class="admin-signal-grid">
      <div class="admin-signal"><span>Planos configurados</span><strong>${plans ? plans.length : '—'}</strong><small>${plans ? 'Fonte: /api/admin/plans' : 'Dados indisponíveis'}</small></div>
      <div class="admin-signal"><span>Quota TomTom</span><strong>${quota && quota.max_calls_per_period == null ? 'Ilimitada' : quota && quota.max_calls_per_period != null ? ui.escapeHtml(quota.max_calls_per_period) : '—'}</strong><small>${quota ? `Período: ${ui.escapeHtml(quota.period_days)} dias` : 'Não configurada ou indisponível'}</small></div>
      <div class="admin-signal"><span>Telemetria global</span><strong>Não exposta</strong><small>A API atual fornece configuração, não consumo global.</small></div>
    </div>`);
  }

  function renderBlocked(route) {
    const labels = { plans: 'Plans & limits', pricing: 'Provider pricing', 'tomtom-quota': 'TomTom quota' };
    setPanel(`${route}-panel`, ui.inlineState('blocked', `${labels[route]} — Parte 2`, 'A navegação está preparada, mas esta funcionalidade pertence à Parte 2.'));
  }

  async function loadRoute(route) {
    if (route === 'overview') return loadOverview();
    if (route === 'interventions') return loadInterventions();
    if (['plans', 'pricing', 'tomtom-quota'].includes(route)) return renderBlocked(route);
  }

  // Reserved for Part 2: existing pricing and quota mutation contracts are intentionally not called here.
  // /api/admin/pricing and /api/admin/settings/tomtom-quota remain out of scope for this delivery.
  // Global provider telemetry is não exposto pela API atual.

  async function submitResolution(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const item = state.selected;
    if (!item) return;
    const submit = $('[type="submit"]', form);
    const feedback = $('#resolution-feedback');
    const body = {
      action: $('#resolution-action', form).value,
      evidenceType: $('#resolution-evidence-type', form).value,
      evidence: $('#resolution-evidence', form).value.trim(),
    };
    if (item.type === 'tomtom' && body.action === 'confirm_sent') {
      body.actualResults = $('#actual-results', form).value;
      body.actualCostMicroUsd = $('#actual-cost', form).value;
    }
    if (body.evidence.length < 20) { feedback.textContent = 'A evidência deve ter pelo menos 20 caracteres.'; return; }
    submit.disabled = true;
    feedback.textContent = 'A submeter decisão…';
    try {
      const endpoint = item.type === 'tomtom' ? `/api/admin/tomtom/interventions/${encodeURIComponent(item.id)}/resolve` : `/api/admin/search-quota/interventions/${encodeURIComponent(item.id)}/resolve`;
      await api.post(endpoint, body);
      $('#resolution-dialog').close();
      setStatus('Intervenção resolvida e quotas atualizadas.', 'success');
      state.loaded.interventions = false;
      state.loaded.overview = false;
      if (state.route === 'interventions') await loadInterventions({ silent: true }); else await loadOverview();
    } catch (error) {
      if (error.status === 409) {
        feedback.innerHTML = 'O estado mudou no servidor. <button type="button" class="admin-link" id="resolution-refresh">Atualizar dados</button> antes de decidir.';
        $('#resolution-refresh')?.addEventListener('click', async () => {
          $('#resolution-dialog')?.close();
          state.loaded.interventions = false;
          state.loaded.overview = false;
          if (state.route === 'interventions') await loadInterventions(); else await loadOverview();
        }, { once: true });
      } else feedback.textContent = error.message;
      if (error.status === 403) api.clearCsrf();
    } finally { submit.disabled = false; }
  }

  function init() {
    $$('.admin-nav-item').forEach((button) => button.addEventListener('click', () => { window.location.hash = button.dataset.route; }));
    $$('[data-route]:not(.admin-nav-item)').forEach((button) => button.addEventListener('click', () => { window.location.hash = button.dataset.route; }));
    window.addEventListener('hashchange', () => setActiveRoute(window.location.hash.slice(1)));
    $('#admin-refresh')?.addEventListener('click', () => { state.loaded = {}; loadRoute(state.route); });
    $('#admin-inspector-close')?.addEventListener('click', closeInspector);
    $('[data-close-inspector]')?.addEventListener('click', closeInspector);
    $('#admin-sidebar-toggle')?.addEventListener('click', () => {
      const sidebar = $('#admin-sidebar');
      const expanded = sidebar?.classList.toggle('is-open');
      $('#admin-sidebar-toggle')?.setAttribute('aria-expanded', String(Boolean(expanded)));
    });
    $$('.admin-nav-item').forEach((button) => button.addEventListener('click', () => $('#admin-sidebar')?.classList.remove('is-open')));
    $('#resolution-form')?.addEventListener('submit', submitResolution);
    $('#resolution-action')?.addEventListener('change', (event) => { $('#tomtom-metrics').hidden = state.selected?.type !== 'tomtom' || event.target.value !== 'confirm_sent'; });
    $('#resolution-dialog')?.addEventListener('close', () => { state.selected = null; });
    $('#resolution-cancel')?.addEventListener('click', () => $('#resolution-dialog')?.close());
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !$('#admin-inspector')?.hidden) closeInspector();
    });
    setActiveRoute(window.location.hash.slice(1) || 'overview');
  }

  document.addEventListener('DOMContentLoaded', init);
}(window));
