import assert from 'node:assert/strict';
import { test } from 'node:test';
const p = await import('../dist/modules/members/share-transfer.policy.js');

test('unpaid installments move in proportion to the shares, rounded down, and a due settles when covered', () => {
  assert.equal(p.movedDueAmount(750000, 5, 1), 150000);
  assert.equal(p.movedDueAmount(100001, 3, 1), 33333);
  assert.equal(p.movedDueAmount(100001, 3, 3), 100001);
  assert.equal(p.movedDueAmount(0, 5, 1), 0); assert.equal(p.movedDueAmount(10, 0, 1), 0);
  const due = { amount: 150000, paidAmount: 150000, waivedAmount: 0, penaltyDue: 0, penaltyPaid: 0, dueDate: new Date('2026-12-31') };
  assert.equal(p.dueStatusAfterChange(due), 'paid');
  assert.equal(p.dueStatusAfterChange({ ...due, amount: 300000 }), 'partial');
  assert.equal(p.dueStatusAfterChange({ ...due, paidAmount: 0 }, new Date('2026-12-01')), 'upcoming');
  assert.equal(p.dueStatusAfterChange({ ...due, paidAmount: 0 }, new Date('2027-01-02')), 'due');
  assert.equal(p.dueStatusAfterChange({ ...due, penaltyDue: 500 }), 'partial', 'an unpaid late fee keeps it open');
});

test('a transfer needs a buyer who can be reached and a complete fee', () => {
  const base = { seller_member_id: 'm1', shares: 1, transferred_on: '2026-12-01', request_key: '7f1f4f3e-8a2b-4c47-9f5e-0b6d2a1c3e4f' };
  assert.equal(p.shareTransferCompleteSchema.safeParse({ ...base, buyer: { kind: 'existing', member_id: 'm2' } }).success, true);
  assert.equal(p.shareTransferCompleteSchema.safeParse({ ...base, buyer: { kind: 'new', name: 'No Contact' } }).success, false, 'a new buyer needs a mobile or a guardian');
  assert.equal(p.shareTransferCompleteSchema.safeParse({ ...base, buyer: { kind: 'new', name: 'Via Guardian', mobile: '', guardians: [{ name: 'Md. Harun', mobile: '+8801682747990' }] } }).success, true);
  assert.equal(p.shareTransferCompleteSchema.safeParse({ ...base, buyer: { kind: 'existing', member_id: 'm2' }, fee_amount: 500 }).success, false, 'a fee needs an account and a payer');
  assert.equal(p.shareTransferCompleteSchema.safeParse({ ...base, buyer: { kind: 'existing', member_id: 'm2' }, transferred_on: '2999-01-01' }).success, false);
  assert.equal(p.shareTransferCompleteSchema.parse({ ...base, buyer: { kind: 'existing', member_id: 'm2' } }).dues_to, 'seller', 'by default the seller keeps the unpaid installments');
  assert.equal(p.pastShareTransferSchema.safeParse({ seller: { former_owner: { name: 'Hosne Ara Begum' } }, buyer_member_id: 'm3', shares: 1, request_key: base.request_key }).success, true);
});
