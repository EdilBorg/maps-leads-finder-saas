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
    if (!quota || typeof quota !== 'object' || !Object.prototype.hasOwnProperty.call(quota, 'maxCallsPerPeriod')) return { value: '—', detail: 'Configuração indisponível' };
    if (quota.configError) return { value: 'Erro de consulta', detail: 'Não foi possível consultar a configuração da quota.' };
    if (quota.invalidConfig) return { value: 'Configuração inválida', detail: 'A quota foi rejeitada por configuração inválida.' };
    const max = quota.maxCallsPerPeriod;
    if (max !== null && (!Number.isInteger(max) || max < 0)) return { value: '—', detail: 'Configuração indisponível' };
    if (quota.periodMode === 'calendar_month_utc') return { value: max === null ? 'Ilimitada' : escapeHtml(max), detail: 'Mês civil UTC' };
    if (quota.periodMode === 'fixed_days' && (!Number.isInteger(quota.periodDays) || quota.periodDays < 1)) return { value: '—', detail: 'Configuração indisponível' };
    if (max === null) return { value: 'Ilimitada', detail: quota.periodDays == null ? 'Sem limite de chamadas' : `Período: ${escapeHtml(quota.periodDays)} dias` };
    if (quota.periodDays == null) return { value: escapeHtml(max), detail: 'Período não disponível' };
    if (!Number.isInteger(quota.periodDays) || quota.periodDays < 1) return { value: '—', detail: 'Configuração indisponível' };
    return { value: escapeHtml(max), detail: `Período de ${escapeHtml(quota.periodDays)} dias` };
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
