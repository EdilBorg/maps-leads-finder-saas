(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MapleadsNavigationState = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function setCurrentNavigation(items, view) {
    Array.prototype.forEach.call(items || [], function (item) {
      if (!item || typeof item.getAttribute !== 'function') return;
      const target = item.getAttribute('data-view');
      if (!target) return;
      const active = target === view;
      if (item.classList) item.classList.toggle('active', active);
      if (active) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    });
  }

  function createSearchOpenButton(documentRef, item, openSearch, className) {
    const button = documentRef.createElement('button');
    button.type = 'button';
    button.className = className || '';
    button.textContent = 'Ver resultados';
    button.setAttribute('aria-label', 'Ver resultados: ' + [item.query, item.location].filter(Boolean).join(', '));
    button.addEventListener('click', function () { openSearch(item.id); });
    return button;
  }

  return { setCurrentNavigation, createSearchOpenButton };
});
