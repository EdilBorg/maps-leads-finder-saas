(function initAdminPlans(root, factory) {
  const components = root.MapleadsAdminComponents || {};
  const value = factory(components).value;
  if (typeof module === 'object' && module.exports) module.exports = value;
  else root.MapleadsAdminPlans = value;
}(typeof window !== 'undefined' ? window : globalThis, function createModule(ui) {
  const PROVIDER_CODES = Object.freeze(['dataforseo', 'tomtom', 'apify', 'brightdata']);
  const PLAN_FIELDS = Object.freeze(['name', 'description', 'priceCents', 'currency', 'maxSearchesPerMonth', 'maxResultsPerMonth', 'maxResultsPerSearch', 'features', 'isActive']);
  const LIMIT_FIELDS = Object.freeze(['maxResultsPerPeriod', 'maxCostMicroUsdPerPeriod', 'maxApiCallsPerPeriod']);

  function valueOf(source, key) { return source && source[key] != null ? source[key] : ''; }

  function integerError(value, emptyAllowed = false) {
    if (emptyAllowed && (value === '' || value == null)) return null;
    const text = String(value);
    if (!/^\d+$/.test(text)) return 'Introduz um inteiro igual ou superior a zero.';
    return Number.isSafeInteger(Number(text)) ? null : 'Introduz um inteiro igual ou superior a zero.';
  }

  function validatePlan(values = {}) {
    const errors = {};
    if (!String(values.name || '').trim()) errors.name = 'Indica um nome para o plano.';
    if (!/^[A-Za-z]{3}$/.test(String(values.currency || ''))) errors.currency = 'Indica uma moeda ISO com 3 letras.';
    ['priceCents', 'maxSearchesPerMonth', 'maxResultsPerMonth', 'maxResultsPerSearch'].forEach((field) => {
      const error = integerError(values[field]);
      if (error) errors[field] = error;
    });
    if (values.features !== '' && values.features != null) {
      try {
        const parsed = typeof values.features === 'string' ? JSON.parse(values.features) : values.features;
        if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') errors.features = 'As features devem ser um objeto JSON.';
      } catch (_) { errors.features = 'As features devem conter JSON válido.'; }
    }
    return errors;
  }

  function planPayload(values = {}) {
    const payload = {
      name: String(values.name || '').trim(),
      description: String(values.description || '').trim(),
      priceCents: Number(values.priceCents),
      currency: String(values.currency || '').trim().toUpperCase(),
      maxSearchesPerMonth: Number(values.maxSearchesPerMonth),
      maxResultsPerMonth: Number(values.maxResultsPerMonth),
      maxResultsPerSearch: Number(values.maxResultsPerSearch),
      features: typeof values.features === 'string' && values.features.trim() ? JSON.parse(values.features) : (values.features || {}),
      isActive: values.isActive === true || values.isActive === 'true' || values.isActive === 'on',
    };
    return Object.fromEntries(PLAN_FIELDS.map((field) => [field, payload[field]]));
  }

  function validateLimit(values = {}) {
    const errors = {};
    LIMIT_FIELDS.forEach((field) => {
      const error = integerError(values[field], true);
      if (error) errors[field] = `${error.replace(/\.$/, '')}, ou deixa vazio para ilimitado.`;
    });
    return errors;
  }

  function limitPayload(values = {}) {
    return Object.fromEntries(LIMIT_FIELDS.map((field) => [field, values[field] === '' || values[field] == null ? null : Number(values[field])]));
  }

  function money(plan) {
    const cents = Number(plan.priceCents);
    return Number.isFinite(cents) ? `${(cents / 100).toFixed(2)} ${String(plan.currency || '')}` : '—';
  }

  function limitValue(value) { return value == null ? 'Ilimitado' : String(value); }

  function renderPlanTable(plans = []) {
    if (!plans.length) return ui.inlineState('empty', 'Não existem planos configurados', 'Cria o primeiro plano para disponibilizar a configuração administrativa.');
    const rows = plans.map((plan) => `<tr>
      <td><strong>${ui.escapeHtml(plan.name)}</strong><br><small>${ui.escapeHtml(plan.description || 'Sem descrição')}</small></td>
      <td>${ui.escapeHtml(money(plan))}</td>
      <td>${ui.escapeHtml(String(plan.maxSearchesPerMonth == null ? '—' : plan.maxSearchesPerMonth))}</td>
      <td>${ui.escapeHtml(String(plan.maxResultsPerMonth == null ? '—' : plan.maxResultsPerMonth))}</td>
      <td>${plan.isActive ? ui.statusMarkup('active') : ui.statusMarkup('blocked')}</td>
      <td><button type="button" class="admin-button admin-button-small" data-plan-edit="${ui.escapeHtml(plan.id)}">Editar</button> <button type="button" class="admin-button admin-button-small" data-plan-limits="${ui.escapeHtml(plan.id)}">Limites</button></td>
    </tr>`);
    return ui.tableShell({ caption: 'Planos configurados', headers: ['Plano', 'Preço', 'Pesquisas / mês', 'Resultados / mês', 'Estado', 'Ações'], rows, empty: 'Não existem planos configurados' });
  }

  function fieldMarkup(label, name, value, type = 'text', extra = '', prefix = 'plan') {
    return `<div class="admin-field"><label for="${prefix}-${name}">${ui.escapeHtml(label)}</label><input id="${prefix}-${name}" name="${ui.escapeHtml(name)}" type="${type}" value="${ui.escapeHtml(valueOf({ value }, 'value'))}" ${extra}></div>`;
  }

  function formMarkup(plan = null) {
    const edit = Boolean(plan);
    const value = (key, fallback = '') => plan && plan[key] != null ? plan[key] : fallback;
    return `<section id="plan-editor" class="admin-editor" hidden aria-labelledby="plan-editor-title"><h3 id="plan-editor-title">${edit ? 'Editar plano' : 'Criar plano'}</h3><form id="plan-form" class="admin-form-grid" novalidate>
      ${fieldMarkup('Nome', 'name', value('name'), 'text', 'required maxlength="120"')}
      <div class="admin-field"><label for="plan-description">Descrição</label><textarea id="plan-description" name="description">${ui.escapeHtml(value('description'))}</textarea></div>
      <div class="admin-form-columns">${fieldMarkup('Preço (cêntimos)', 'priceCents', value('priceCents', 0), 'number', 'min="0" step="1" required')}${fieldMarkup('Moeda', 'currency', value('currency', 'USD'), 'text', 'maxlength="3" required')}</div>
      <div class="admin-form-columns">${fieldMarkup('Pesquisas / mês', 'maxSearchesPerMonth', value('maxSearchesPerMonth', 0), 'number', 'min="0" step="1" required')}${fieldMarkup('Resultados / mês', 'maxResultsPerMonth', value('maxResultsPerMonth', 0), 'number', 'min="0" step="1" required')}</div>
      ${fieldMarkup('Resultados / pesquisa', 'maxResultsPerSearch', value('maxResultsPerSearch', 200), 'number', 'min="0" step="1" required')}
      <div class="admin-field"><label for="plan-features">Features (JSON)</label><textarea id="plan-features" name="features">${ui.escapeHtml(JSON.stringify(value('features', {}), null, 2))}</textarea></div>
      <label class="admin-checkbox"><input name="isActive" type="checkbox" ${value('isActive', true) ? 'checked' : ''}> Plano ativo</label>
      <p id="plan-form-feedback" class="admin-feedback" role="alert" aria-live="assertive"></p><div class="admin-dialog-actions"><button type="button" class="admin-button" data-plan-cancel>Cancelar</button><button type="submit" class="admin-button admin-button-primary">Guardar plano</button></div>
    </form></section>`;
  }

  function limitsMarkup(plan = null) {
    const current = Object.fromEntries((plan?.providerLimits || []).map((limit) => [limit.providerCode, limit]));
    const selected = current[PROVIDER_CODES[0]] || {};
    return `<section id="limits-editor" class="admin-editor" hidden aria-labelledby="limits-editor-title"><h3 id="limits-editor-title">Limites por provider</h3><form id="limits-form" class="admin-form-grid" novalidate>
      <div class="admin-field"><label for="limit-provider">Provider</label><select id="limit-provider" name="provider">${PROVIDER_CODES.map((code) => `<option value="${code}">${code}</option>`).join('')}</select></div>
      ${LIMIT_FIELDS.map((field) => fieldMarkup(field.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`), field, selected[field] == null ? '' : selected[field], 'number', 'min="0" step="1"', 'limit')).join('')}
      <p class="admin-field-help">Deixa vazio para ilimitado. Zero significa nenhuma utilização permitida.</p><p id="limits-form-feedback" class="admin-feedback" role="alert" aria-live="assertive"></p><div class="admin-dialog-actions"><button type="button" class="admin-button" data-limits-cancel>Cancelar</button><button type="submit" class="admin-button admin-button-primary">Guardar limites</button></div>
    </form></section>`;
  }

  function errorMessage(error) {
    if (error && error.status === 401) return 'A sessão expirou. Inicia sessão novamente.';
    if (error && error.status === 403) return 'Não tens permissão para esta operação.';
    if (error && error.status === 409) return 'O estado mudou no servidor. Atualiza os planos antes de continuar.';
    return error?.message || 'Não foi possível concluir a operação.';
  }

  function extractPlansResponse(response) {
    if (!response || response.ok !== true || !Array.isArray(response.plans)) throw new Error('Resposta de planos inválida.');
    return response.plans;
  }

  function createSubmissionGate() {
    let active = false;
    return { tryStart: () => { if (active) return false; active = true; return true; }, finish: () => { active = false; } };
  }

  function createController({ api, rootElement, confirmFn = () => true, onStatus = () => {} }) {
    let plans = [];
    let selectedPlan = null;
    const submissionGate = createSubmissionGate();
    function renderShell() {
      rootElement.innerHTML = `<div class="admin-panel-header"><div><h2>Plans &amp; limits</h2><p>Configuração dos planos e dos limites reais por provider.</p></div><button type="button" class="admin-button admin-button-primary" data-plan-create>Novo plano</button></div><div id="plans-feedback"></div><div id="plans-list"></div>${formMarkup()}${limitsMarkup()}`;
      rootElement.querySelector('[data-plan-create]').addEventListener('click', () => openCreate());
      rootElement.querySelector('[data-plan-cancel]').addEventListener('click', closeEditors);
      rootElement.querySelector('[data-limits-cancel]').addEventListener('click', closeEditors);
      rootElement.querySelector('#plan-form').addEventListener('submit', submitPlan);
      rootElement.querySelector('#limits-form').addEventListener('submit', submitLimit);
    }
    function renderList() {
      const list = rootElement.querySelector('#plans-list');
      if (!list) return;
      list.innerHTML = renderPlanTable(plans);
      list.querySelectorAll('[data-plan-edit]').forEach((button) => button.addEventListener('click', () => openEdit(button.dataset.planEdit)));
      list.querySelectorAll('[data-plan-limits]').forEach((button) => button.addEventListener('click', () => openLimits(button.dataset.planLimits)));
    }
    function feedback(id, message, kind = 'error') {
      const target = rootElement.querySelector(`#${id}`);
      if (target) target.innerHTML = message ? ui.inlineState(kind, message, '') : '';
    }
    function closeEditors() { rootElement.querySelectorAll('.admin-editor').forEach((editor) => { editor.hidden = true; }); selectedPlan = null; }
    function openCreate() { selectedPlan = null; rootElement.querySelector('#plan-editor').outerHTML = formMarkup(); rootElement.querySelector('#plan-form').addEventListener('submit', submitPlan); rootElement.querySelector('[data-plan-cancel]').addEventListener('click', closeEditors); rootElement.querySelector('#plan-editor').hidden = false; rootElement.querySelector('#plan-name').focus(); }
    function openEdit(id) { selectedPlan = plans.find((plan) => String(plan.id) === String(id)); if (!selectedPlan) return; rootElement.querySelector('#plan-editor').outerHTML = formMarkup(selectedPlan); rootElement.querySelector('#plan-form').addEventListener('submit', submitPlan); rootElement.querySelector('[data-plan-cancel]').addEventListener('click', closeEditors); rootElement.querySelector('#plan-editor').hidden = false; rootElement.querySelector('#plan-name').focus(); }
    function openLimits(id) { selectedPlan = plans.find((plan) => String(plan.id) === String(id)); if (!selectedPlan) return; rootElement.querySelector('#limits-editor').outerHTML = limitsMarkup(selectedPlan); rootElement.querySelector('#limits-form').addEventListener('submit', submitLimit); rootElement.querySelector('[data-limits-cancel]').addEventListener('click', closeEditors); rootElement.querySelector('#limits-editor').hidden = false; rootElement.querySelector('#limit-provider').addEventListener('change', updateLimitFields); rootElement.querySelector('#limit-provider').focus(); }
    function values(form, names) { return Object.fromEntries(names.map((name) => { const element = form.elements[name]; return [name, element?.type === 'checkbox' ? element.checked : element?.value ?? '']; })); }
    function showErrors(target, errors) { target.textContent = Object.values(errors).join(' '); }
    async function submitPlan(event) {
      event.preventDefault(); if (!submissionGate.tryStart()) return; const form = event.currentTarget; const raw = values(form, PLAN_FIELDS); const errors = validatePlan(raw); const feedbackTarget = rootElement.querySelector('#plan-form-feedback');
      if (Object.keys(errors).length) { showErrors(feedbackTarget, errors); submissionGate.finish(); return; }
      const planName = String(raw.name || '').trim();
      const confirmation = selectedPlan ? `Confirmar alterações ao plano "${selectedPlan.name}"?` : `Criar o plano "${planName}"?`;
      if (!confirmFn(confirmation)) { submissionGate.finish(); return; }
      form.querySelector('[type="submit"]').disabled = true; feedbackTarget.textContent = 'A guardar…';
      try {
        if (selectedPlan) await api.patch(`/api/admin/plans/${encodeURIComponent(selectedPlan.id)}`, planPayload(raw)); else await api.post('/api/admin/plans', planPayload(raw));
        closeEditors();
        const refreshed = await load();
        onStatus(refreshed === null ? 'Plano guardado, mas não foi possível atualizar a lista.' : 'Plano guardado.', refreshed === null ? 'warning' : 'success');
      }
      catch (error) { feedbackTarget.textContent = errorMessage(error); onStatus(errorMessage(error), 'error'); }
      finally { submissionGate.finish(); form.querySelector('[type="submit"]').disabled = false; }
    }
    function updateLimitFields() {
      const limit = (selectedPlan?.providerLimits || []).find((item) => item.providerCode === rootElement.querySelector('#limit-provider').value) || {};
      LIMIT_FIELDS.forEach((field) => { const element = rootElement.querySelector(`[name="${field}"]`); if (element) element.value = limit[field] == null ? '' : limit[field]; });
    }
    async function submitLimit(event) {
      event.preventDefault(); if (!selectedPlan || !submissionGate.tryStart()) return; const form = event.currentTarget; const raw = values(form, LIMIT_FIELDS); const errors = validateLimit(raw); const feedbackTarget = rootElement.querySelector('#limits-form-feedback');
      if (Object.keys(errors).length) { showErrors(feedbackTarget, errors); submissionGate.finish(); return; }
      const providerCode = String(form.elements.provider.value || '').trim();
      const confirmation = `Confirmar alteração dos limites do provider "${providerCode}" no plano "${selectedPlan.name}"?`;
      if (!confirmFn(confirmation)) { submissionGate.finish(); return; }
      form.querySelector('[type="submit"]').disabled = true; feedbackTarget.textContent = 'A guardar…';
      try {
        await api.put(`/api/admin/plans/${encodeURIComponent(selectedPlan.id)}/limits/${encodeURIComponent(form.elements.provider.value)}`, limitPayload(raw));
        closeEditors();
        const refreshed = await load();
        onStatus(refreshed === null ? 'Limites guardados, mas não foi possível atualizar a lista.' : 'Limites guardados.', refreshed === null ? 'warning' : 'success');
      }
      catch (error) { feedbackTarget.textContent = errorMessage(error); onStatus(errorMessage(error), 'error'); }
      finally { submissionGate.finish(); form.querySelector('[type="submit"]').disabled = false; }
    }
    async function load() {
      const list = rootElement.querySelector('#plans-list'); if (list) list.innerHTML = ui.inlineState('loading', 'A carregar planos…', 'A consultar /api/admin/plans.');
      let loaded = false;
      try {
        const response = await api.get('/api/admin/plans');
        plans = extractPlansResponse(response);
        renderList();
        loaded = true;
        return plans;
      } catch (error) {
        const message = errorMessage(error);
        feedback('plans-feedback', message);
        if (list) list.innerHTML = ui.inlineState('error', 'Não foi possível carregar os planos.', message);
        return null;
      } finally {
        if (!loaded && list && /admin-inline-loading/.test(list.innerHTML)) list.innerHTML = ui.inlineState('error', 'Não foi possível carregar os planos.', 'A lista não foi atualizada.');
      }
    }
    async function mount() { renderShell(); return load(); }
    return { mount, load, getPlans: () => plans, openCreate, openEdit, openLimits, closeEditors, submitPlan, submitLimit };
  }

  const value = { PROVIDER_CODES, PLAN_FIELDS, LIMIT_FIELDS, validatePlan, planPayload, validateLimit, limitPayload, renderPlanTable, errorMessage, extractPlansResponse, createSubmissionGate, createController };
  return { value };
}));
