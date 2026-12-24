import assert from 'node:assert/strict';
import { test } from 'node:test';
const p = await import('../dist/modules/land/land.policy.js');
const types = await import('../dist/core/projects/project-types.js');

test('ownership splits follow shares and always add up to the call total', () => {
  const members = [{ id: 'a', shares: 3 }, { id: 'b', shares: 2 }, { id: 'c', shares: 2 }];
  const rows = p.splitContribution(100000, members, 'ownership');
  assert.deepEqual(rows, [{ memberId: 'a', amount: 42857 }, { memberId: 'b', amount: 28572 }, { memberId: 'c', amount: 28571 }]);
  // The spare taka goes to the largest fraction (b and c tie at .43; b comes first).
  assert.equal(rows.reduce((sum, row) => sum + row.amount, 0), 100000);
  const odd = p.splitContribution(7, [{ id: 'x', shares: 1 }, { id: 'y', shares: 1 }, { id: 'z', shares: 1 }], 'ownership');
  assert.deepEqual(odd.map((row) => row.amount), [3, 2, 2]);
});

test('equal splits ignore shares and members without shares are skipped only for ownership', () => {
  const members = [{ id: 'a', shares: 5 }, { id: 'b', shares: 0 }, { id: 'c', shares: 1 }];
  assert.deepEqual(p.splitContribution(90, members, 'equal').map((row) => row.amount), [30, 30, 30]);
  assert.deepEqual(p.splitContribution(60, members, 'ownership'), [{ memberId: 'a', amount: 50 }, { memberId: 'c', amount: 10 }]);
  assert.deepEqual(p.splitContribution(60, [{ id: 'a', shares: 0 }], 'ownership'), []);
  assert.throws(() => p.splitContribution(0, members, 'equal'), RangeError);
  assert.throws(() => p.splitContribution(10.5, members, 'equal'), RangeError);
});

test('the overview separates land price, contributions, share sales and the projected surplus', () => {
  const s = p.landSummary({ agreedPrice: 5_00_00_000, landPricePaid: 1_00_00_000, landPricePending: 20_00_000, contributionsCalled: 1_50_00_000, contributionsPaid: 1_20_00_000, advanceHeld: 5_00_000, expensesPaid: 1_30_00_000, expensesPending: 20_00_000, otherIncome: 50_000, saleTotalShares: 100, salePricePerShare: 8_00_000, sharesSold: 40, saleValue: 3_20_00_000, saleCollected: 1_00_00_000, cashBalance: 95_50_000 });
  assert.deepEqual(s.land_price, { agreed: 5_00_00_000, paid: 1_00_00_000, awaiting_payment: 20_00_000, remaining: 4_00_00_000, paid_percent: 20 });
  assert.equal(s.contributions.outstanding, 30_00_000);
  assert.equal(s.contributions.paid_percent, 80);
  assert.equal(s.share_sale.available_shares, 60);
  assert.equal(s.share_sale.planned_value, 8_00_00_000);
  assert.equal(s.share_sale.receivable, 2_20_00_000);
  // Paid and pending expenses already include the land paid so far; only the unpaid land price is added.
  assert.equal(s.money.total_cost, 1_30_00_000 + 20_00_000 + 4_00_00_000);
  assert.equal(s.money.expected_sale_value, 3_20_00_000 + 60 * 8_00_000);
  assert.equal(s.money.projected_surplus, 8_00_00_000 - 5_50_00_000);
});

test('an empty project has no divisions by zero', () => {
  const s = p.landSummary({ agreedPrice: 0, landPricePaid: 0, landPricePending: 0, contributionsCalled: 0, contributionsPaid: 0, advanceHeld: 0, expensesPaid: 0, expensesPending: 0, otherIncome: 0, saleTotalShares: 0, salePricePerShare: 0, sharesSold: 0, saleValue: 0, saleCollected: 0, cashBalance: 0 });
  assert.equal(s.land_price.paid_percent, 0);
  assert.equal(s.contributions.paid_percent, 0);
  assert.equal(s.share_sale.sold_percent, 0);
  assert.equal(s.money.projected_surplus, 0);
});

test('member positions show agreed ownership next to what each member has paid in', () => {
  const rows = p.memberPositions([
    { id: 'a', name: 'Rahim', shares: 3, called: 30000, paid: 30000, advance: 10000 },
    { id: 'b', name: 'Karim', shares: 1, called: 10000, paid: 0, advance: 0 }
  ]);
  assert.equal(rows[0].ownership_percent, 75);
  assert.equal(rows[0].contributed, 40000);
  assert.equal(rows[0].contribution_percent, 100);
  assert.equal(rows[1].outstanding, 10000);
  assert.equal(rows[1].contribution_percent, 0);
});

test('settings, calls, links, sales and documents reject bad input', () => {
  assert.equal(p.landSettingsSchema.safeParse({ agreed_price: 50000000, planned_uses: ['hotel', 'market'] }).success, true);
  assert.equal(p.landSettingsSchema.safeParse({ planned_uses: ['hotel', 'hotel'] }).success, false);
  assert.equal(p.landSettingsSchema.safeParse({ agreed_price: -1 }).success, false);
  assert.equal(p.landSettingsSchema.safeParse({ unknown: 1 }).success, false);
  // Stored records with one bad field keep their good fields.
  assert.deepEqual(p.landSettings({ land_name: 'Purbachal plot', agreed_price: 'lots' }), { land_name: 'Purbachal plot', area_unit: 'decimal', planned_uses: [] });
  assert.equal(p.callCreateSchema.safeParse({ name: 'Soil test', due_date: '2026-12-31', split_method: 'ownership' }).success, false);
  assert.equal(p.callCreateSchema.safeParse({ name: 'Soil test', due_date: '2026-12-31', split_method: 'ownership', total_amount: 120000 }).success, true);
  assert.equal(p.callCreateSchema.safeParse({ name: 'Boundary', due_date: '2026-12-31', split_method: 'custom', amounts: [{ member_id: 'a', amount: 0 }] }).success, false);
  assert.equal(p.callCreateSchema.safeParse({ name: 'Boundary', due_date: '2026-12-31', split_method: 'custom', amounts: [{ member_id: 'a', amount: 5000 }] }).success, true);
  assert.equal(p.linkSchema.safeParse({ entry_type: 'income', entry_id: 'x', stage_id: null, purpose: 'land_price' }).success, false);
  assert.equal(p.linkSchema.safeParse({ entry_type: 'expense', entry_id: 'x', stage_id: null, purpose: 'land_price' }).success, true);
  assert.equal(p.saleCreateSchema.safeParse({ buyer_name: 'Buyer', shares: 3000, price_per_share: 1_000_000, sale_date: '2026-12-20' }).success, false);
  assert.equal(p.documentCreateSchema.safeParse({ file_id: 'f', title: 'Deed', entry_type: 'expense' }).success, false);
  assert.equal(p.documentCreateSchema.safeParse({ file_id: 'f', title: 'Deed', category: 'deed' }).success, true);
});

test('land development uses the fund ledger and stays off until enabled', () => {
  assert.equal(types.usesFundEngine('land_development'), true);
  assert.equal(types.usesFundEngine('fund_shares'), true);
  assert.equal(types.usesFundEngine('construction'), false);
  const old = process.env.LAND_DEVELOPMENT_ENABLED;
  delete process.env.LAND_DEVELOPMENT_ENABLED;
  assert.equal(types.landDevelopmentEnabled(), false);
  process.env.LAND_DEVELOPMENT_ENABLED = 'true';
  assert.equal(types.landDevelopmentEnabled(), true);
  if (old === undefined) delete process.env.LAND_DEVELOPMENT_ENABLED; else process.env.LAND_DEVELOPMENT_ENABLED = old;
  assert.equal(p.DEFAULT_LAND_STAGES.length, 11);
  assert.equal(new Set(p.DEFAULT_LAND_STAGES.map((stage) => stage.key)).size, 11);
});
