const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const app = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');

describe('dashboard and history table accessibility', () => {
  it('uses explicit keyboard-operable controls to open searches', () => {
    assert.match(app, /dashboard-open-search/);
    assert.match(app, /history-open-search/);
    assert.match(app, /openButton\.type = 'button'/);
    assert.match(app, /delBtn\.textContent = 'Eliminar'/);
    assert.match(app, /delBtn\.setAttribute\('aria-label'/);
    assert.doesNotMatch(app, /tr\.addEventListener\('click',\s*\(\)\s*=>\s*openSearch/);
  });

  it('updates aria-current for the active navigation item', () => {
    assert.match(app, /setAttribute\('aria-current', 'page'\)/);
    assert.match(app, /removeAttribute\('aria-current'\)/);
  });

  it('exposes loading and error announcements for dashboard and history', () => {
    assert.match(html, /id="history-status"[^>]*aria-live="polite"/);
    assert.match(app, /history-status/);
    assert.match(app, /loading\.id = 'dashboard-recent-loading'[\s\S]*setAttribute\('role', 'status'\)/);
  });
});
