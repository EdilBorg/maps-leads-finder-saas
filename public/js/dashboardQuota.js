(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MapleadsDashboardQuota = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function numberOrNull(value) {
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function buildDashboardQuotaView(data) {
    const payload = data && typeof data === 'object' ? data : {};
    const trial = payload.trial && typeof payload.trial === 'object' ? payload.trial : {};
    const subscription = payload.subscription && typeof payload.subscription === 'object'
      ? payload.subscription
      : null;
    const currentPlan = payload.currentPlan && typeof payload.currentPlan === 'object'
      ? payload.currentPlan
      : {};

    return {
      planName: currentPlan.type === 'paid'
        ? (currentPlan.name || 'Pro')
        : currentPlan.type === 'trial' ? 'Free' : null,
      free: {
        granted: typeof trial.granted === 'boolean' ? trial.granted : null,
        limit: numberOrNull(trial.maxSearches),
        used: numberOrNull(trial.searchesUsed),
        reserved: numberOrNull(trial.searchesReserved),
        available: numberOrNull(trial.searchesRemaining),
      },
      pro: subscription ? {
        active: subscription.status === 'active',
        limit: numberOrNull(subscription.maxSearchesPerMonth),
        used: numberOrNull(subscription.searchesUsed),
        reserved: numberOrNull(subscription.searchesReserved),
        available: numberOrNull(subscription.searchesRemaining),
      } : null,
    };
  }

  function readDashboardQuotaResponse(response) {
    if (response == null) return { status: 'loading', view: null, message: null };
    if (!response.ok || !response.data || typeof response.data !== 'object' || Array.isArray(response.data)) {
      const error = response.data && typeof response.data.error === 'string' ? response.data.error : null;
      return {
        status: 'error',
        view: null,
        message: error || 'Não foi possível carregar a utilização.',
      };
    }
    return { status: 'ready', view: buildDashboardQuotaView(response.data), message: null };
  }

  return { buildDashboardQuotaView, readDashboardQuotaResponse };
});
