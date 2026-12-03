/**
 * Tests for TomTom reconciliation during search cancellation.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

describe('TomTom Cancel Reconciliation — code structure', () => {
  const srcPath = path.join(__dirname, '..', 'src', 'services', 'searchService.js');
  const content = fs.readFileSync(srcPath, 'utf8');
  const lines = content.split('\n');

  it('activeRuns entry includes engineResult field initialized to null', () => {
    assert.match(content, /engineResult:\s*null/, 'runEntry must include engineResult: null');
    assert.match(content, /_activeRun:\s*runEntry/, '_activeRun must be passed to runSearchJob');
  });

  it('engineResult is persisted to activeRun after runEngine completes', () => {
    assert.match(
      content,
      /if \(ctx\._activeRun\) ctx\._activeRun\.engineResult = engineResult;/,
      'engineResult must be persisted to activeRun after runEngine'
    );
  });

  it('cancelSearch reads globalTomTomReserve and commits TomTom quota', () => {
    const cancelIdx = content.indexOf('async function cancelSearch');
    assert.ok(cancelIdx >= 0, 'cancelSearch function must exist');

    const cancelSection = content.slice(cancelIdx);
    const nextFnIdx = cancelSection.indexOf('\nasync function ');
    const cancelBody = nextFnIdx > 0 ? cancelSection.slice(0, nextFnIdx) : cancelSection;

    assert.match(cancelBody, /globalTomTomReserve/, 'must read globalTomTomReserve');
    assert.match(cancelBody, /commitTrialGlobalTomTom/, 'must commit TomTom quota');
  });

  it('runSearchJob commits TomTom quota on DB cancelled early return path', () => {
    let dbCancelledLineNum = -1;
    // Search the full file for the DB cancelled check (around line 473 in 1-indexed)
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes("st.rows[0] && st.rows[0].status === 'cancelled'")) {
        dbCancelledLineNum = i;
        break;
      }
    }
    assert.ok(dbCancelledLineNum > 0, 'Must find DB cancelled check');

    let foundCommit = false;
    // Look ahead enough lines to cover the commit block starting at ~494
    for (let i = dbCancelledLineNum; i < Math.min(dbCancelledLineNum + 60, lines.length); i++) {
      if (lines[i].includes('commitTrialGlobalTomTom')) {
        foundCommit = true;
        break;
      }
    }
    assert.ok(foundCommit, 'Must commit TomTom quota before DB-cancelled return');
  });

  it('runSearchJob commits TomTom quota on engine-cancelled path', () => {
    let engineCancelledLineNum = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes('engineResult.cancelled || engineResult.searchStatus === \'cancelled\'')) {
        engineCancelledLineNum = i;
        break;
      }
    }
    assert.ok(engineCancelledLineNum > 0, 'Must find engine cancelled check');

    // Look ahead 50 lines since the commit is after some UPDATE query
    let foundCommit = false;
    for (let i = engineCancelledLineNum; i < Math.min(engineCancelledLineNum + 50, lines.length); i++) {
      if (lines[i].includes('commitTrialGlobalTomTom')) {
        foundCommit = true;
        break;
      }
    }
    assert.ok(foundCommit, 'Must commit TomTom quota before engine-cancelled return');
  });
});

describe('TomTom reconciliation idempotency', () => {
  it('commitTrialGlobalTomTom appears in multiple code paths', () => {
    const srcPath = path.join(__dirname, '..', 'src', 'services', 'searchService.js');
    const content = fs.readFileSync(srcPath, 'utf8');

    const matches = content.match(/commitTrialGlobalTomTom/g) || [];
    assert.ok(matches.length >= 5, `Expected at least 5 commitTrialGlobalTomTom calls, found ${matches.length}`);
  });
});

describe('DataForSEO postedCost scoping in catch blocks', () => {
  const srcPath = path.join(__dirname, '..', 'src', 'services', 'providers', 'dataForSeoProvider.js');
  const content = fs.readFileSync(srcPath, 'utf8');

  it('postedCost declared before try block', () => {
    const searchIdx = content.indexOf('async function search');
    assert.ok(searchIdx >= 0, 'search function must exist');

    const searchBody = content.slice(searchIdx, searchIdx + 2000);

    const postedCostDeclIdx = searchBody.indexOf('let postedCost');
    const tryIdx = searchBody.indexOf('try {');
    assert.ok(postedCostDeclIdx >= 0, 'postedCost must be declared');
    assert.ok(tryIdx >= 0, 'try block must exist');
    assert.ok(postedCostDeclIdx < tryIdx, 'postedCost must be declared before try block');
  });

  it('postedCost used with null check in TIMEOUT path', () => {
    const timeoutIdx = content.indexOf("err.code === 'PROVIDER_TIMEOUT'");
    assert.ok(timeoutIdx >= 0, 'TIMEOUT branch must exist');

    const timeoutBlock = content.slice(timeoutIdx, timeoutIdx + 500);
    assert.match(timeoutBlock, /postedCost != null/, 'TIMEOUT must check postedCost != null');
  });

  it('postedCost used with null check in AUTH_ERROR path', () => {
    const authIdx = content.indexOf("err.code === 'AUTH_ERROR'");
    assert.ok(authIdx >= 0, 'AUTH_ERROR branch must exist');

    const authBlock = content.slice(authIdx, authIdx + 500);
    assert.match(authBlock, /postedCost != null/, 'AUTH_ERROR must check postedCost != null');
  });

  it('CANCELLED path does not reference postedCost', () => {
    const cancelledIdx = content.indexOf("err.code === 'CANCELLED'");
    assert.ok(cancelledIdx >= 0, 'CANCELLED branch must exist');

    const cancelledBlock = content.slice(cancelledIdx, cancelledIdx + 200);
    assert.ok(!cancelledBlock.includes('postedCost'), 'CANCELLED should not reference postedCost');
  });
});
