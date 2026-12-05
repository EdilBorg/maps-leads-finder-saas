(function initAdminRoute(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MapleadsAdminRoute = api;
}(typeof window !== 'undefined' ? window : globalThis, function createRouteTools() {
  const titles = {
    overview: 'Overview operacional',
    interventions: 'Interventions',
    plans: 'Plans & limits',
    pricing: 'Provider pricing',
    'tomtom-quota': 'TomTom quota',
  };

  function normalizeRoute(route) { return Object.prototype.hasOwnProperty.call(titles, route) ? route : 'overview'; }
  function routeTitle(route) { return titles[normalizeRoute(route)]; }

  function applyRouteTitle(documentRef, route) {
    const nextRoute = normalizeRoute(route);
    const title = routeTitle(nextRoute);
    const heading = documentRef.getElementById('admin-page-title');
    const routeHeading = documentRef.getElementById('admin-route-title');
    if (heading) heading.textContent = title;
    if (routeHeading) routeHeading.textContent = title;
    documentRef.title = `${title} · Mapleads Admin`;
    return nextRoute;
  }

  return { titles, normalizeRoute, routeTitle, applyRouteTitle };
}));
