import assert from 'node:assert/strict';
import { test } from 'node:test';
const x = await import('../dist/modules/land/land-extras.policy.js');
const p = await import('../dist/modules/land/land.policy.js');

test('the lottery is repeatable from its seed and gives every ticket at most one unit', () => {
  const entries = [{ sale_id: 'a', buyer: 'A', tickets: 3 }, { sale_id: 'b', buyer: 'B', tickets: 1 }, { sale_id: 'c', buyer: 'C', tickets: 2 }];
  const units = Array.from({ length: 6 }, (_, i) => ({ id: `u${i}`, label: `Shop G-0${i + 1}` }));
  const first = x.drawUnits({ seed: 'f00d', entries, units }), again = x.drawUnits({ seed: 'f00d', entries, units });
  assert.deepEqual(first, again);
  assert.deepEqual(Object.fromEntries(['a', 'b', 'c'].map((id) => [id, first.results.filter((row) => row.sale_id === id).length])), { a: 3, b: 1, c: 2 });
  assert.equal(new Set(first.results.map((row) => row.unit_id)).size, 6);
  assert.deepEqual(first.waiting, []);
  // Another seed gives another order; fewer units than tickets leaves some buyers waiting.
  assert.notDeepEqual(x.drawUnits({ seed: 'beef', entries, units }).results.map((row) => row.sale_id), first.results.map((row) => row.sale_id));
  const short = x.drawUnits({ seed: 'f00d', entries, units: units.slice(0, 4) });
  assert.equal(short.results.length, 4);
  assert.equal(short.waiting.reduce((n, row) => n + row.left, 0), 2);
});

test('the seeded shuffle is fair enough: each position is reached by every item', () => {
  const seen = new Map();
  for (let i = 0; i < 400; i++) {
    const order = x.seededShuffle(['a', 'b', 'c', 'd'], `seed-${i}`);
    seen.set(order[0], (seen.get(order[0]) ?? 0) + 1);
  }
  for (const item of ['a', 'b', 'c', 'd']) assert.ok(seen.get(item) > 60, `${item} first ${seen.get(item)} times`);
});

test('unit runs, label order and investment moved by transfers', () => {
  assert.deepEqual(x.unitRange('Shop G-', 1, 12).slice(0, 2), ['Shop G-01', 'Shop G-02']);
  assert.equal(x.unitRange('Shop G-', 1, 12).at(-1), 'Shop G-12');
  assert.deepEqual(x.unitRange('F', 5, 3), []);
  assert.deepEqual(['Flat 10A', 'Flat 2B', 'Flat 2A'].map((label) => ({ label, sortOrder: 0 })).sort(x.byUnitLabel).map((u) => u.label), ['Flat 2A', 'Flat 2B', 'Flat 10A']);
  const moved = x.transferredBalances([{ sellerMemberId: 's', buyerMemberId: 'b', investedAmount: 300_000 }, { sellerMemberId: 'b', buyerMemberId: 'n', investedAmount: 100_000 }, { sellerMemberId: 's', buyerMemberId: null, investedAmount: 5 }]);
  assert.deepEqual(Object.fromEntries(moved), { s: -300_000, b: 200_000, n: 100_000 });
  assert.equal(x.proportionalInvestment(1_200_000, 3, 1), 400_000);
  assert.equal(x.proportionalInvestment(1_000_000, 3, 1), 333_333);
  assert.equal(x.suggestedFee(450_000, 2), 9_000);
  assert.equal(x.suggestedFee(450_000, undefined), 0);
});

test('a transfer changes each investor\'s part of the profit; the total stays the same', () => {
  const before = p.memberPositions([{ id: 's', name: 'S', shares: 3, called: 900, paid: 900, advance: 0 }, { id: 'b', name: 'B', shares: 1, called: 300, paid: 300, advance: 0 }]);
  const after = p.memberPositions([{ id: 's', name: 'S', shares: 2, called: 900, paid: 900, advance: 0, transferred: -300 }, { id: 'b', name: 'B', shares: 2, called: 300, paid: 300, advance: 0, transferred: 300 }]);
  assert.deepEqual(before.map((row) => row.contribution_percent), [75, 25]);
  assert.deepEqual(after.map((row) => [row.contributed, row.contribution_percent]), [[600, 50], [600, 50]]);
  assert.equal(after.reduce((n, row) => n + row.contributed, 0), before.reduce((n, row) => n + row.contributed, 0));
});

test('transfer and unit inputs are checked', () => {
  const base = { shares: 1, invested_amount: 400_000, buyer: { kind: 'existing', member_id: 'm' }, transferred_on: '2026-12-20', request_key: '1b671a64-40d5-491d-8315-c34d7d24e6e2' };
  assert.equal(x.transferCompleteSchema.safeParse(base).success, true);
  assert.equal(x.transferCompleteSchema.safeParse({ ...base, fee_amount: 5000 }).success, false, 'a fee needs an account and who pays it');
  assert.equal(x.transferCompleteSchema.safeParse({ ...base, fee_amount: 5000, fee_account_id: 'cash', fee_paid_by: 'buyer' }).success, true);
  assert.equal(x.transferCompleteSchema.safeParse({ ...base, buyer: { kind: 'new', name: 'Rumana Akter', mobile: '01712345678', email: 'RUMANA@example.com' } }).data.buyer.email, 'rumana@example.com');
  assert.equal(x.transferRequestSchema.safeParse({ shares: 0 }).success, false);
  assert.equal(x.unitsCreateSchema.safeParse({ category_id: 'c', labels: ['A-1', 'a-1'] }).success, false, 'labels are unique ignoring case');
  assert.equal(x.unitUpdateSchema.safeParse({}).success, false);
});

test('a category price rises on its dates; expected sales use today\'s price', async () => {
  const s = await import('../dist/modules/land/land.service.js');
  const category = { id: 'c', sharesForSale: 10, askingPrice: 400_000, isActive: true, priceSteps: [{ starts_on: '2027-01-01', price: 450_000 }, { starts_on: '2027-03-01', price: 500_000 }] };
  assert.equal(p.priceOn(category, '2026-12-31'), 400_000);
  assert.equal(p.priceOn(category, '2027-01-01'), 450_000);
  assert.equal(p.priceOn(category, '2027-06-01'), 500_000);
  assert.deepEqual(p.nextPrice(category, '2027-01-15'), { starts_on: '2027-03-01', price: 500_000 });
  assert.equal(p.nextPrice(category, '2027-06-01'), null);
  assert.deepEqual(p.priceSteps('junk'), []);
  const sold = [{ shares: 2, totalAmount: 800_000, categoryId: 'c' }];
  assert.equal(s.categoryPlan([category], sold, '2026-12-31').plannedValue, 800_000 + 8 * 400_000);
  assert.equal(s.categoryPlan([category], sold, '2027-02-01').plannedValue, 800_000 + 8 * 450_000);
  assert.equal(p.priceStepsSchema.safeParse([{ starts_on: '2027-01-01', price: 1 }, { starts_on: '2027-01-01', price: 2 }]).success, false, 'each date once');
  assert.deepEqual(p.priceStepsSchema.parse([{ starts_on: '2027-03-01', price: 2 }, { starts_on: '2027-01-01', price: 1 }]).map((step) => step.starts_on), ['2027-01-01', '2027-03-01']);
  assert.equal(p.categoryCreateSchema.safeParse({ name: 'Shop', shares_for_sale: 1000, asking_price: 2_000_000, price_steps: [{ starts_on: '2027-01-01', price: 3_000_000 }] }).success, false, 'the highest price must fit');
});

test('an investor takes shares free, with no price or plan; anyone else pays a price', () => {
  const base = { shares: 1, sale_date: '2026-12-26', category_id: 'c' };
  assert.equal(p.saleCreateSchema.safeParse({ ...base, investor_member_id: 'm', price_per_share: 0 }).success, true);
  assert.equal(p.saleCreateSchema.safeParse({ ...base, investor_member_id: 'm', price_per_share: 100 }).success, false);
  assert.equal(p.saleCreateSchema.safeParse({ ...base, investor_member_id: 'm', price_per_share: 0, plan: [{ label: 'Full price', due_date: '2026-12-26', amount: 1 }] }).success, false);
  assert.equal(p.saleCreateSchema.safeParse({ ...base, price_per_share: 0, buyer_name: 'Buyer' }).success, false, 'an outside buyer pays');
  assert.equal(p.saleCreateSchema.safeParse({ ...base, price_per_share: 450_000 }).success, false, 'an outside buyer needs a name');
  assert.equal(p.saleCreateSchema.safeParse({ ...base, price_per_share: 450_000, buyer_name: 'Buyer' }).success, true);
  assert.equal(p.shareClaimSchema.safeParse({ shares: 0 }).success, false);
});
