import assert from 'node:assert/strict';
import { test } from 'node:test';
const p = await import('../dist/modules/land/land.policy.js');

test('a distribution is shared by what each investor put in, to the last taka', () => {
  const rows = p.splitByInvestment(1_000_000, [{ id: 'a', invested: 300_000 }, { id: 'b', invested: 300_000 }, { id: 'c', invested: 300_000 }, { id: 'd', invested: 0 }]);
  assert.deepEqual(rows.map(row => [row.id, row.amount, row.basis_points]), [['a', 333_334, 3333], ['b', 333_333, 3333], ['c', 333_333, 3333]]);
  assert.equal(rows.reduce((n, row) => n + row.amount, 0), 1_000_000);
  const uneven = p.splitByInvestment(9_000_000, [{ id: 'x', invested: 1_400_000 }, { id: 'y', invested: 2_800_000 }, { id: 'z', invested: 700_000 }]);
  assert.deepEqual(uneven.map(row => row.amount), [2_571_429, 5_142_857, 1_285_714]);
  assert.equal(uneven.reduce((n, row) => n + row.amount, 0), 9_000_000);
  assert.deepEqual(p.splitByInvestment(500, [{ id: 'a', invested: 0 }]), []);
  // Large amounts stay exact.
  const big = p.splitByInvestment(2_000_000_000, [{ id: 'a', invested: 1_999_999_999 }, { id: 'b', invested: 1 }]);
  assert.equal(big.reduce((n, row) => n + row.amount, 0), 2_000_000_000);
});

test('profit summary gives capital back first, then profit, and keeps money for committed costs', () => {
  const s = p.profitSummary({ invested: 10_000_000, distributed: 12_000_000, expectedSaleValue: 30_000_000, otherIncome: 500_000, totalCost: 22_500_000, saleCollected: 18_000_000, cashBalance: 6_000_000, committed: 2_000_000 });
  assert.equal(s.capital_returned, 10_000_000);
  assert.equal(s.profit_paid, 2_000_000);
  assert.equal(s.projected_profit, 8_000_000);
  assert.equal(s.projected_roi_percent, 80);
  assert.equal(s.projected_return, 18_000_000);
  assert.equal(s.still_to_return, 6_000_000);
  assert.equal(s.available_to_distribute, 4_000_000);
  const early = p.profitSummary({ invested: 10_000_000, distributed: 3_000_000, expectedSaleValue: 0, otherIncome: 0, totalCost: 4_000_000, saleCollected: 0, cashBalance: 1_000_000, committed: 3_000_000 });
  assert.equal(early.capital_returned, 3_000_000); assert.equal(early.profit_paid, 0); assert.equal(early.available_to_distribute, 0); assert.equal(early.projected_roi_percent, -40);
});

test('a share project is created by name or linked by id, and a distribution needs its account and a request key', () => {
  assert.equal(p.shareProjectSchema.safeParse({ mode: 'create', name: 'Meghna Green Residents' }).success, true);
  assert.equal(p.shareProjectSchema.safeParse({ mode: 'link', project_id: 'proj1' }).success, true);
  assert.equal(p.shareProjectSchema.safeParse({ mode: 'link' }).success, false);
  assert.equal(p.distributionCreateSchema.safeParse({ title: 'First return', total_amount: 100, account_id: 'a', distributed_on: '2026-12-25', request_key: '6f1c2a5e-7b9d-4c1e-9a3b-2d4e5f6a7b8c' }).success, true);
  assert.equal(p.distributionCreateSchema.safeParse({ title: 'First return', total_amount: 0, account_id: 'a', distributed_on: '2026-12-25', request_key: '6f1c2a5e-7b9d-4c1e-9a3b-2d4e5f6a7b8c' }).success, false);
  assert.equal(p.landSettingsSchema.safeParse({ share_project_id: 'proj1' }).success, true);
});
