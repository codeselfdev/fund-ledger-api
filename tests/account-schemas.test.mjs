import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountSetupInputSchema, accountUpdateInputSchema, visibleAccountNumber, visibleText } from '../dist/core/validation/account.schemas.js';

test('invisible characters pasted with bank details are removed, Bangla joiners in names are kept', () => {
  assert.equal(visibleAccountNumber('\u200b0012\u200d3416 45\u202c'), '00123416 45');
  assert.equal(visibleText('Pubali\u200f Bank\u00ad'), 'Pubali Bank');
  assert.equal(visibleText('র\u200d্যাব'), 'র\u200d্যাব', 'a zero-width joiner shapes Bangla text');
  const bank = accountSetupInputSchema.parse({ type: 'bank', bank_name: 'City Bank', account_name: 'Sunrise', account_number: '001234567890\u202c', branch_name: 'Mirpur' });
  assert.equal(bank.account_number, '001234567890'); assert.equal(bank.name, 'City Bank · Mirpur · 7890');
});

test('account edits: something to change, only true for default, no balance', () => {
  assert.equal(accountUpdateInputSchema.safeParse({}).success, false);
  assert.equal(accountUpdateInputSchema.safeParse({ is_default: false }).success, false);
  assert.equal(accountUpdateInputSchema.safeParse({ balance: 10 }).success, false);
  assert.deepEqual(accountUpdateInputSchema.parse({ name: null }), { name: null });
  assert.deepEqual(accountUpdateInputSchema.parse({ is_default: true, branch_name: ' Pallabi\u200e ' }), { is_default: true, branch_name: 'Pallabi' });
});
