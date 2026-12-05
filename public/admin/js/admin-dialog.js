(function initAdminDialog(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MapleadsAdminDialog = api;
}(typeof window !== 'undefined' ? window : globalThis, function createDialogHelpers() {
  const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  function focusableElements(container) {
    return Array.from(container?.querySelectorAll(FOCUSABLE) || []).filter((element) => !element.hidden && !element.closest?.('[hidden]') && element.getAttribute?.('aria-hidden') !== 'true');
  }

  function handleDialogKeydown(event, container, onEscape) {
    if (event.key === 'Escape') { onEscape(); return true; }
    if (event.key !== 'Tab') return false;
    const elements = focusableElements(container);
    if (!elements.length) { event.preventDefault(); return true; }
    const first = elements[0];
    const last = elements[elements.length - 1];
    if (event.shiftKey && event.target === first) { event.preventDefault(); last.focus(); return true; }
    if (!event.shiftKey && event.target === last) { event.preventDefault(); first.focus(); return true; }
    return false;
  }

  function openDialog({ container, background, focusTarget, activeElement }) {
    if (!container || !container.hidden) {
      if (focusTarget) focusTarget.focus();
      return activeElement || null;
    }
    container.hidden = false;
    background?.setAttribute('inert', '');
    focusTarget?.focus();
    return activeElement || null;
  }

  function closeDialog({ container, background, returnFocus }) {
    if (container) container.hidden = true;
    background?.removeAttribute('inert');
    returnFocus?.focus?.();
  }

  return { focusableElements, handleDialogKeydown, openDialog, closeDialog };
}));
