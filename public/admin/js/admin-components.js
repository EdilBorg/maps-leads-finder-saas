(function initAdminComponents(root, factory) {
  root.MapleadsAdminComponents = factory();
}(typeof window !== 'undefined' ? window : globalThis, function createModule() {
  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }

  function formatDate(value) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('pt-PT', { dateStyle: 'medium', timeStyle: 'short' });
  }

  function statusLabel(value) {
    const labels = {
      intervention: 'Intervenção', open: 'Aberta', pending: 'Pendente', active: 'Ativo',
      resolved: 'Resolvida', expired: 'Libertada', committed: 'Confirmada', released: 'Libertada',
      error: 'Erro', blocked: 'Bloqueado',
    };
    return labels[String(value || '').toLowerCase()] || (value ? String(value) : '—');
  }

  function statusMarkup(value) {
    const normalized = String(value || 'unknown').toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    return `<span class="admin-status admin-status-${escapeHtml(normalized)}"><span aria-hidden="true"></span>${escapeHtml(statusLabel(value))}</span>`;
  }

  function inlineState(kind, title, detail, action = '') {
    const actionMarkup = action ? `<button type="button" class="admin-link" data-action="${escapeHtml(action)}">Tentar novamente</button>` : '';
    return `<div class="admin-inline-state admin-inline-${escapeHtml(kind)}" role="${kind === 'error' ? 'alert' : 'status'}"><strong>${escapeHtml(title)}</strong><p>${escapeHtml(detail || '')}</p>${actionMarkup}</div>`;
  }

  function tableShell({ caption, headers, rows, empty }) {
    if (!rows.length) return inlineState('empty', empty || 'Sem registos', 'Não existem dados disponíveis neste momento.');
    return `<div class="admin-table-wrap"><table class="admin-table"><caption>${escapeHtml(caption)}</caption><thead><tr>${headers.map((header) => `<th scope="col">${escapeHtml(header)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
  }

  return { escapeHtml, formatDate, statusMarkup, inlineState, tableShell };
}));
