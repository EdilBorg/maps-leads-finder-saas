(function initAdminApi(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MapleadsAdminApi = factory();
}(typeof window !== 'undefined' ? window : globalThis, function createModule() {
  class AdminApiError extends Error {
    constructor(message, details = {}) {
      super(message);
      this.name = 'AdminApiError';
      this.status = details.status || 0;
      this.code = details.code || null;
      this.data = details.data || null;
    }
  }

  function createAdminApi({ fetchImpl, csrfPath = '/api/auth/csrf' } = {}) {
    const requestFetch = fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    if (!requestFetch) throw new Error('fetch is required');
    let csrfToken = null;

    async function readResponse(response) {
      let data = null;
      try { data = await response.json(); } catch (_) { data = null; }
      if (!response.ok) {
        const message = data && (data.error || data.message) || `Pedido administrativo falhou (${response.status}).`;
        throw new AdminApiError(message, {
          status: response.status,
          code: data && data.code,
          data,
        });
      }
      if (data == null) throw new AdminApiError('Resposta administrativa inválida.', { status: response.status });
      return data;
    }

    async function ensureCsrf() {
      if (csrfToken) return csrfToken;
      const response = await requestFetch(csrfPath, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      });
      const data = await readResponse(response);
      if (!data.csrfToken) throw new AdminApiError('Token CSRF não recebido.', { status: response.status, data });
      csrfToken = data.csrfToken;
      return csrfToken;
    }

    async function request(url, { method = 'GET', body, headers = {} } = {}) {
      const upperMethod = String(method).toUpperCase();
      const nextHeaders = { Accept: 'application/json', ...headers };
      const options = { method: upperMethod, credentials: 'same-origin', headers: nextHeaders };
      if (!['GET', 'HEAD', 'OPTIONS'].includes(upperMethod)) {
        nextHeaders['X-CSRF-Token'] = await ensureCsrf();
        nextHeaders['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body || {});
      }
      const response = await requestFetch(url, options);
      return readResponse(response);
    }

    return {
      get: (url) => request(url),
      post: (url, body) => request(url, { method: 'POST', body }),
      put: (url, body) => request(url, { method: 'PUT', body }),
      patch: (url, body) => request(url, { method: 'PATCH', body }),
      clearCsrf: () => { csrfToken = null; },
      request,
      AdminApiError,
    };
  }

  return { createAdminApi, AdminApiError };
}));
