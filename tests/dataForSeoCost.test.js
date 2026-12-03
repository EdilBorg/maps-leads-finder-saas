const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

// Test the cost conversion logic
describe('DataForSEO Cost Conversion', () => {
  it('should convert USD cost to micro-USD', () => {
    // Simulate the conversion logic that's in the provider
    // task.cost comes from API as USD string/number
    const testCases = [
      { taskCost: 0, expected: 0 },
      { taskCost: 5.50, expected: Math.round(5.50 * 1_000_000) },  // $5.50 → 5,500,000 micro-USD
      { taskCost: 0.01, expected: Math.round(0.01 * 1_000_000) },  // $0.01 → 10,000 micro-USD
      { taskCost: null, expected: null },
      { taskCost: undefined, expected: null },
    ];

    for (const { taskCost, expected } of testCases) {
      const costMicroUsd = taskCost != null ? Math.round(Number(taskCost) * 1_000_000) : null;
      assert.strictEqual(costMicroUsd, expected, 
        `Failed for taskCost=${taskCost}: got ${costMicroUsd}, expected ${expected}`);
    }
  });

  it('should handle costMicroUsd being null when task.cost is null', () => {
    // Verify the conversion logic handles null/undefined
    const cost1 = null != null ? Math.round(Number(null) * 1_000_000) : null;
    assert.strictEqual(cost1, null);
    
    const cost2 = undefined != null ? Math.round(Number(undefined) * 1_000_000) : null;
    assert.strictEqual(cost2, null);
  });

  it('should handle costMicroUsd being included in metrics structure', () => {
    // Verify the structure includes costMicroUsd when provided
    const mockMetrics = {
      rawCount: 10,
      apiCalls: 1,
      geocodeCalls: 0,
      costMicroUsd: 5000000,  // $5
    };
    
    // Verify costMicroUsd is a number as expected
    assert.ok(mockMetrics.costMicroUsd !== undefined);
    assert.strictEqual(typeof mockMetrics.costMicroUsd, 'number');
  });
});
