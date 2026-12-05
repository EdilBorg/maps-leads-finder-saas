const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { setCurrentNavigation, createSearchOpenButton } = require('../public/js/navigationState');

function navItem(view, active, current) {
  const attributes = { 'data-view': view };
  if (current) attributes['aria-current'] = current;
  const classes = new Set(active ? ['active'] : []);
  return {
    attributes,
    classes,
    getAttribute(name) { return this.attributes[name] || null; },
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
    classList: {
      toggle(name, force) {
        if (force) classes.add(name);
        else classes.delete(name);
      },
    },
  };
}

describe('customer navigation state', () => {
  it('sets aria-current only on the active view and syncs active styling', () => {
    const dashboard = navItem('dashboard', true, 'page');
    const history = navItem('history', false, null);

    setCurrentNavigation([dashboard, history], 'history');

    assert.equal(dashboard.attributes['aria-current'], undefined);
    assert.equal(dashboard.classes.has('active'), false);
    assert.equal(history.attributes['aria-current'], 'page');
    assert.equal(history.classes.has('active'), true);
  });

  it('leaves controls without a view target untouched', () => {
    const control = navItem('history', false, null);
    setCurrentNavigation([control], 'settings');
    assert.equal(control.attributes['aria-current'], undefined);
    assert.equal(control.classes.has('active'), false);
  });

  it('creates a named native button that opens only its search', () => {
    const listeners = {};
    const button = {
      tagName: 'BUTTON',
      attributes: {},
      addEventListener(name, callback) { listeners[name] = callback; },
      setAttribute(name, value) { this.attributes[name] = value; },
    };
    const document = { createElement: (tag) => {
      assert.equal(tag, 'button');
      return button;
    } };
    const search = { id: 'search-7', query: 'Dentista', location: 'Maputo' };
    let openedId = null;

    const action = createSearchOpenButton(document, search, (id) => { openedId = id; }, 'history-open-search');

    assert.equal(action.type, 'button');
    assert.equal(action.textContent, 'Ver resultados');
    assert.equal(action.attributes['aria-label'], 'Ver resultados: Dentista, Maputo');
    listeners.click();
    assert.equal(openedId, 'search-7');
  });
});
