import assert from 'node:assert/strict';
import { test } from 'node:test';
const p = await import('../dist/modules/land/land.policy.js');
const s = await import('../dist/modules/land/land.service.js');

test('a payment plan has a down payment on the sale date, then equal installments that add up to the price', () => {
  const plan = p.buildSalePlan({ total: 10_000_000, saleDate: '2026-12-24', downPayment: 2_000_000, installments: 3, everyMonths: 3, firstDueDate: '2027-01-31' });
  assert.deepEqual(plan.map(row => [row.label, row.due_date, row.amount]), [
    ['Down payment', '2026-12-24', 2_000_000], ['Installment 1', '2027-01-31', 2_666_666], ['Installment 2', '2027-04-30', 2_666_666], ['Installment 3', '2027-07-31', 2_666_668],
  ]);
  assert.equal(plan.reduce((n, row) => n + row.amount, 0), 10_000_000);
  assert.deepEqual(p.buildSalePlan({ total: 500, saleDate: '2026-12-24', downPayment: 0, installments: 0, everyMonths: 1, firstDueDate: '2027-01-01' }), [{ label: 'Full price', due_date: '2026-12-24', amount: 500 }]);
  assert.equal(p.addMonthsToDate('2027-01-31', 1), '2027-02-28');
});

test('payments fill the oldest due first and the plan shows what is overdue, due and next', () => {
  const plan = [{ label: 'Down payment', due_date: '2026-11-01', amount: 100 }, { label: 'Installment 1', due_date: '2026-12-01', amount: 200 }, { label: 'Installment 2', due_date: '2026-12-24', amount: 200 }, { label: 'Installment 3', due_date: '2027-03-01', amount: 200 }];
  const status = p.salePlanStatus(plan, 150, '2026-12-24');
  assert.deepEqual(status.rows.map(row => [row.status, row.paid, row.remaining]), [['paid', 100, 0], ['overdue', 50, 150], ['due', 0, 200], ['upcoming', 0, 200]]);
  assert.equal(status.overdue, 150);
  assert.equal(status.due_now, 350);
  assert.deepEqual(status.next_due, { label: 'Installment 1', due_date: '2026-12-01', amount: 150 });
  assert.equal(p.salePlanStatus(plan, 700, '2026-12-24').next_due, null);
});

test('a sale plan must add up to the total and run in date order', () => {
  const base = { buyer_name: 'Buyer', shares: 2, price_per_share: 1000, sale_date: '2026-12-20' };
  assert.equal(p.saleCreateSchema.safeParse({ ...base, plan: [{ label: 'Down payment', due_date: '2026-12-20', amount: 500 }, { label: 'Installment 1', due_date: '2027-01-20', amount: 1500 }] }).success, true);
  assert.equal(p.saleCreateSchema.safeParse({ ...base, plan: [{ label: 'Down payment', due_date: '2026-12-20', amount: 500 }] }).success, false);
  assert.equal(p.saleCreateSchema.safeParse({ ...base, plan: [{ label: 'A', due_date: '2027-02-20', amount: 1000 }, { label: 'B', due_date: '2027-01-20', amount: 1000 }] }).success, false);
  assert.equal(p.saleCreateSchema.safeParse({ ...base, plan: [{ label: 'A', due_date: '2026-12-01', amount: 2000 }] }).success, false);
  assert.equal(p.saleUpdateSchema.safeParse({ buyer_address: 'Road 4, Dhaka' }).success, true);
  assert.equal(p.saleUpdateSchema.safeParse({}).success, false);
  assert.equal(p.categoryCreateSchema.safeParse({ name: 'Penthouse', shares_for_sale: 2, asking_price: 9_500_000 }).success, true);
  assert.equal(p.categoryCreateSchema.safeParse({ name: 'Large', shares_for_sale: 0, asking_price: 100 }).success, false);
});

test('categories give the sale totals: open ones count what is left, closed ones only what they sold', () => {
  const categories = [{ id: 'l', sharesForSale: 10, askingPrice: 400, isActive: true }, { id: 'p', sharesForSale: 2, askingPrice: 900, isActive: true }, { id: 'x', sharesForSale: 5, askingPrice: 100, isActive: false }];
  const sales = [{ shares: 3, totalAmount: 1260, categoryId: 'l' }, { shares: 1, totalAmount: 100, categoryId: 'x' }, { shares: 1, totalAmount: 300, categoryId: null }];
  assert.deepEqual(s.categoryPlan(categories, sales), { totalShares: 10 + 2 + 1 + 1, plannedValue: 1260 + 7 * 400 + 2 * 900 + 100 + 300, unsoldValue: 7 * 400 + 2 * 900 });
  assert.equal(s.categoryPlan([], sales), null);
  const summary = p.landSummary({ agreedPrice: 0, landPricePaid: 0, landPricePending: 0, contributionsCalled: 0, contributionsPaid: 0, advanceHeld: 0, expensesPaid: 0, expensesPending: 0, otherIncome: 0,
    saleTotalShares: 60, salePricePerShare: 1, sharesSold: 5, saleValue: 1660, saleCollected: 0, cashBalance: 0, categoryPlan: s.categoryPlan(categories, sales) });
  assert.equal(summary.share_sale.total_shares, 14);
  assert.equal(summary.share_sale.available_shares, 9);
  assert.equal(summary.share_sale.by_category, true);
  assert.equal(summary.money.expected_sale_value, 1660 + 7 * 400 + 2 * 900);
});
