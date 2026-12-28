import assert from 'node:assert/strict';
import { test } from 'node:test';
import { availableCatalog, defaultPins, visiblePins } from '../dist/modules/shortcuts/shortcuts.policy.js';

test('payroll catalogue includes shared business tools and dedicated payroll tools', () => {
  const config = availableCatalog('payroll_pf', ['owner']);
  for (const key of ['accounts','income','expenses','assets','notices','polls','notifications','payroll_settings','payroll_import']) assert.ok(config.tools.some(t => t.key === key), key);
  assert.deepEqual(config.quick_add.map(t => t.key), ['payroll_add_bill','add_income','add_expense','add_notice']);
  assert.deepEqual(defaultPins('payroll_pf', ['owner']), ['payroll_employees','payroll_attendance','payroll_run','payroll_leave','payroll_bills','payroll_pf','accounts','expenses']);
});
test('payroll member metadata and old pins cannot expose private financial tools', () => {
  const config = availableCatalog('payroll_pf', ['member']);
  const keys = config.tools.map(t => t.key);
  assert.deepEqual(keys, ['payroll_run','payroll_leave','payroll_bills','payroll_pf','payroll_attendance']);
  assert.deepEqual(config.quick_add.map(t => t.key), ['payroll_apply_leave','payroll_add_bill']);
  assert.deepEqual(visiblePins(['accounts','income','expenses','ledger','payroll_run'], keys), ['payroll_run']);
  assert.deepEqual(defaultPins('payroll_pf', ['member'], {member_shortcuts: ['income']}), ['payroll_attendance','payroll_run','payroll_leave','payroll_bills','payroll_pf']);
  assert.ok(!availableCatalog('fund_shares', ['owner']).tools.some(t => t.key.startsWith('payroll_')));
});
test('payroll staff defaults ignore legacy fund shortcuts and respect role restrictions', () => {
  for (const role of ['accountant','cashier','approver','auditor']) {
    const config = availableCatalog('payroll_pf', [role]);
    assert.ok(defaultPins('payroll_pf', [role], {accountant_shortcuts: ['members']}).includes('payroll_run'));
    for (const key of ['accounts','income','expenses','ledger']) assert.ok(config.tools.some(t => t.key === key), `${role}: ${key}`);
    for (const key of ['payroll_settings','payroll_import','roles','polls','notices']) assert.ok(!config.tools.some(t => t.key === key), `${role}: ${key}`);
  }
});

test('land Quick add has Shareholder after Investor; the server and app catalogues stay identical', async () => {
  assert.deepEqual(availableCatalog('land_development', ['owner']).quick_add.map(t => t.key), ['add_member', 'add_shareholder', 'add_income', 'add_expense']);
  assert.deepEqual(availableCatalog('fund_shares', ['owner']).quick_add.map(t => t.key), ['add_member', 'add_income', 'add_expense', 'add_notice']);
  assert.ok(!availableCatalog('land_development', ['cashier']).quick_add.some(t => t.key === 'add_shareholder'));
  const { availableForAccess } = await import('../dist/modules/shortcuts/shortcuts.access.js');
  const custom = (land_sales) => availableForAccess('land_development', { roles: [], customRoleOnly: true, menuPermissions: { land_sales } });
  assert.ok(!custom({ read: true, write: false }).tools.some(t => t.key === 'land_add_shareholder'), 'reading share sales is not enough to add a shareholder');
  assert.ok(custom({ read: true, write: true }).tools.some(t => t.key === 'land_add_shareholder'));
  assert.ok(custom({ read: true, write: true }).quick_add.some(t => t.key === 'add_shareholder'));
  const fs = await import('node:fs');
  const mobile = new URL('../../FundLedgerMobile/src/domain/shortcutCatalog.json', import.meta.url);
  if (fs.existsSync(mobile)) assert.equal(fs.readFileSync(mobile, 'utf8'), fs.readFileSync(new URL('../src/modules/shortcuts/catalog.json', import.meta.url), 'utf8'));
});
