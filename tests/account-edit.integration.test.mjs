import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';

const url = process.env.ACCOUNT_EDIT_TEST_DATABASE_URL; // a disposable, migrated database
process.env.DATABASE_URL = url ?? 'postgresql://unused:unused@127.0.0.1:1/unused';
process.env.JWT_SECRET ??= 'disposable-account-edit-test';
process.env.UPLOAD_STORAGE = 'local';
process.env.UPLOAD_LOCAL_DIR ??= '/tmp/account-edit-test-uploads';

const RLM = '\u200f', PDF = '\u202c', ZWSP = '\u200b';

test('accounts: bank details can be corrected, the label follows, and the default can move', { skip: !url }, async () => {
  const { prisma } = await import('../dist/core/prisma/client.js');
  const { parseArgs, run } = await import('../dist/scripts/seed-presentation-demo.js');
  const { accountsRouter } = await import('../dist/modules/accounts/accounts.routes.js');
  const { errorHandler } = await import('../dist/core/http/error-handler.js');
  try {
    await run(parseArgs(['--owner-email=o@example.com', '--member-email=m@example.com', '--only=fund_shares', '--apply']), () => {});
    const tenant = await prisma.tenant.findUnique({ where: { slug: 'fund-nesta-presentation' } });
    const fund = await prisma.project.findFirst({ where: { tenantId: tenant.id, projectType: 'fund_shares', isActive: true } });
    const owner = await prisma.projectMembership.findFirst({ where: { projectId: fund.id, role: 'owner', isActive: true } });
    const other = await prisma.project.findFirst({ where: { tenantId: tenant.id, id: { not: fund.id } } });
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => {
      const roles = (req.header('x-role') ?? 'owner').split(',');
      req.auth = { sessionId: 's', tenantId: tenant.id, projectId: req.header('x-project') ?? fund.id, userId: owner.userId, roles, builtinRoles: roles, memberId: null, memberIds: [] };
      next();
    });
    app.use('/accounts', accountsRouter); app.use(errorHandler);
    const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (path, { method = 'GET', body, headers = {} } = {}) => {
      const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json() };
    };
    const data = (r) => r.body.data ?? r.body;
    const patch = (id, body, headers) => call(`/accounts/${id}`, { method: 'PATCH', body, headers });
    const defaults = () => prisma.account.count({ where: { projectId: fund.id, isDefault: true } });
    try {
      // New accounts lose characters pasted along with the number, so the label shows the real last four digits.
      const made = await call('/accounts', { method: 'POST', body: { type: 'bank', bank_name: ` Pubali Bank PLC${RLM} `, account_name: 'Shuvra Chaya', account_number: `${ZWSP}0981234561645${PDF}`, branch_name: 'Pallabi', opening_balance: 12244586 } });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      const bank = data(made);
      assert.equal(bank.accountNumber, '0981234561645'); assert.equal(bank.bankName, 'Pubali Bank PLC');
      assert.equal(bank.name, 'Pubali Bank PLC · Pallabi · 1645');

      // An account saved before this fix: the number and the label carry an invisible mark.
      const dirty = await prisma.account.create({ data: { tenantId: tenant.id, projectId: fund.id, name: `Dirty Bank · Pallabi · 645${PDF}`, type: 'bank', bankName: 'Dirty Bank', accountName: 'Shuvra Chaya', accountNumber: `00981645${PDF}`, branchName: 'Pallabi', balance: 500 } });
      const fixed = await patch(dirty.id, { account_number: `00981645` });
      assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
      assert.equal(data(fixed).accountNumber, '00981645'); assert.equal(data(fixed).name, 'Dirty Bank · Pallabi · 1645', 'a suggested label follows the corrected number');
      assert.equal(data(fixed).balance, 500, 'editing details never touches the balance');

      // A label someone chose stays when the details change; clearing it goes back to the suggestion.
      const named = await patch(dirty.id, { name: '  Main collection account ' });
      assert.equal(data(named).name, 'Main collection account');
      assert.equal(data(await patch(dirty.id, { branch_name: 'Mirpur DOHS' })).name, 'Main collection account');
      const reset = data(await patch(dirty.id, { name: null }));
      assert.equal(reset.name, 'Dirty Bank · Mirpur DOHS · 1645'); assert.equal(reset.branchName, 'Mirpur DOHS');

      // Exactly one default, and it moves only by choosing another account.
      const before = await defaults();
      const moved = await patch(bank.id, { is_default: true });
      assert.equal(moved.status, 200); assert.equal(data(moved).isDefault, true);
      assert.equal(await defaults(), 1, `one default (was ${before})`);
      assert.equal((await patch(bank.id, { is_default: false })).status, 400, 'a default is replaced, not switched off');
      assert.equal(data(await patch(dirty.id, { is_default: true })).isDefault, true);
      assert.equal((await prisma.account.findUnique({ where: { id: bank.id } })).isDefault, false);
      assert.equal(await defaults(), 1);
      const audit = await prisma.activity.findFirst({ where: { entityId: dirty.id, action: 'account.made_default' } });
      assert.ok(audit, 'making an account the default is audited');

      // Refusals.
      assert.equal((await patch(bank.id, {})).status, 400, 'nothing to change');
      assert.equal((await patch(bank.id, { balance: 1 })).status, 400, 'balances are not editable here');
      assert.equal((await patch(bank.id, { account_number: `  ${PDF} ` })).status, 400, 'an account number made of invisible characters is empty');
      assert.equal((await patch(bank.id, { name: 'Main collection account' })).status, 200);
      assert.equal((await patch(dirty.id, { name: 'Main collection account' })).status, 409, 'labels stay unique in the project');
      const cash = await prisma.account.create({ data: { tenantId: tenant.id, projectId: fund.id, name: 'Petty cash test', type: 'cash', balance: 0 } });
      assert.equal((await patch(cash.id, { bank_name: 'City Bank' })).status, 400, 'cash accounts have no bank details');
      assert.equal((await patch(cash.id, { name: null })).status, 400);
      assert.equal(data(await patch(cash.id, { name: 'Site cash' })).name, 'Site cash');
      assert.equal((await patch(cash.id, { name: 'Office' }, { 'x-role': 'member' })).status, 403, 'members cannot edit accounts');
      assert.equal((await patch(cash.id, { name: 'Office' }, { 'x-role': 'accountant' })).status, 200, 'accountants can');
      if (other) assert.equal((await patch(cash.id, { name: 'Elsewhere' }, { 'x-project': other.id })).status, 404, 'another project cannot reach it');
      assert.equal(await prisma.accountTransaction.count({ where: { accountId: { in: [dirty.id, cash.id] } } }), 0, 'no money moved');
      assert.equal((await prisma.account.findUnique({ where: { id: bank.id } })).balance, 12244586);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await prisma.$disconnect();
  }
});
