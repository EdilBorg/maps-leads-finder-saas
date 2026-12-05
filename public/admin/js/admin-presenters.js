(function initAdminPresenters(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MapleadsAdminPresenters = api;
}(typeof window !== 'undefined' ? window : globalThis, function createPresenters() {
  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }

  function quotaLabel(quota) {
    if (!quota || typeof quota !== 'object' || !Object.prototype.hasOwnProperty.call(quota, 'maxCallsPerPeriod')) {
      return { value: '—', detail: 'Não configurada ou indisponível' };
    }
    const max = quota.maxCallsPerPeriod;
    if (max === null) return { value: 'Ilimitada', detail: quota.periodDays == null ? 'Sem limite de chamadas' : `Período: ${escapeHtml(quota.periodDays)} dias` };
    if (Number.isInteger(max) && max >= 0) return { value: escapeHtml(max), detail: quota.periodDays == null ? 'Período não disponível' : `Período: ${escapeHtml(quota.periodDays)} dias` };
    return { value: '—', detail: 'Configuração inválida ou indisponível' };
  }

  function renderOverviewSignals({ plans = null, quota = null } = {}) {
    const signal = quotaLabel(quota);
    return `<div class="admin-signal-grid">
      <div class="admin-signal"><span>Planos configurados</span><strong>${plans ? plans.length : '—'}</strong><small>${plans ? 'Fonte: /api/admin/plans' : 'Dados indisponíveis'}</small></div>
      <div class="admin-signal"><span>Quota TomTom</span><strong>${signal.value}</strong><small>${signal.detail}</small></div>
      <div class="admin-signal"><span>Telemetria global</span><strong>Não exposta</strong><small>A API atual fornece configuração, não consumo global.</small></div>
    </div>`;
  }

  return { quotaLabel, renderOverviewSignals };
}));
