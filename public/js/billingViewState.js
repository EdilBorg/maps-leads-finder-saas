(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MapleadsBillingViewState = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function objectSection(response) {
    if (response == null) return { status: 'loading', data: null, payload: null };
    if (!response.ok || !response.data || typeof response.data !== 'object' || Array.isArray(response.data)) {
      return { status: 'error', data: null, payload: null };
    }
    return { status: 'available', data: response.data, payload: response.data };
  }

  function arraySection(response, key) {
    if (response == null) return { status: 'loading', data: null, payload: null };
    if (!response.ok || !response.data || typeof response.data !== 'object' || Array.isArray(response.data) ||
        !Array.isArray(response.data[key])) {
      return { status: 'error', data: null, payload: null };
    }
    const data = response.data[key];
    return {
      status: data.length ? 'available' : 'empty',
      data,
      payload: response.data,
    };
  }

  function buildBillingState(responses) {
    const input = responses || {};
    return {
      quota: objectSection(input.quota),
      plans: arraySection(input.plans, 'plans'),
      payments: arraySection(input.payments, 'payments'),
      methods: arraySection(input.methods, 'methods'),
    };
  }

  function hasData(section) {
    return !!section && (section.status === 'available' || section.status === 'empty');
  }

  function bindRetry(button, retry) {
    if (button && typeof button.addEventListener === 'function' && typeof retry === 'function') {
      button.addEventListener('click', retry);
    }
  }

  return { buildBillingState, hasData, bindRetry };
});
