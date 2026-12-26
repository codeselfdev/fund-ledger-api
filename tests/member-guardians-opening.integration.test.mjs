import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import express from 'express';

const url = process.env.OPENING_TEST_DATABASE_URL; // a disposable, migrated database
process.env.DATABASE_URL = url ?? 'postgresql://unused:unused@127.0.0.1:1/unused';
process.env.JWT_SECRET ??= 'disposable-opening-test';
process.env.UPLOAD_STORAGE = 'local';
process.env.UPLOAD_LOCAL_DIR ??= '/tmp/opening-test-uploads';

test('members without a mobile, guardians, and history from before the opening balance work on a real database', { skip: !url }, async () => {
  const { prisma } = await import('../dist/core/prisma/client.js');
  const { parseArgs, run } = await import('../dist/scripts/seed-presentation-demo.js');
  const { membersRouter } = await import('../dist/modules/members/members.routes.js');
  const { depositsRouter } = await import('../dist/modules/deposits/deposits.routes.js');
  const { expensesRouter } = await import('../dist/modules/expenses/expenses.routes.js');
  const { reversalsRouter } = await import('../dist/modules/reversals/reversals.routes.js');
  const { errorHandler } = await import('../dist/core/http/error-handler.js');
  try {
    await run(parseArgs(['--owner-email=o@example.com', '--member-email=m@example.com', '--only=fund_shares', '--apply']), () => {});
    const tenant = await prisma.tenant.findUnique({ where: { slug: 'fund-nesta-presentation' } });
    const fund = await prisma.project.findFirst({ where: { tenantId: tenant.id, projectType: 'fund_shares', isActive: true } });
    const owner = await prisma.projectMembership.findFirst({ where: { projectId: fund.id, role: 'owner', isActive: true } });
    await prisma.project.update({ where: { id: fund.id }, data: { totalShares: { increment: 5 } } }); // room for the new members
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => {
      const roles = (req.header('x-role') ?? 'owner').split(',');
      req.auth = { sessionId: 's', tenantId: tenant.id, projectId: fund.id, userId: owner.userId, roles, builtinRoles: roles, memberId: null, memberIds: [] };
      next();
    });
    app.use('/members', membersRouter); app.use('/deposits', depositsRouter); app.use('/expenses', expensesRouter); app.use('/reversals', reversalsRouter); app.use(errorHandler);
    const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (path, { method = 'GET', body, headers = {} } = {}) => {
      const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json() };
    };
    const data = (r) => r.body.data ?? r.body;
    try {
      // Up to three guardians; a member without a mobile gets no login and no sign-in code.
      const guardians = [{ name: 'Md. Harun', relation: 'Guardian', mobile: '+8801000000990' }, { name: 'Second Contact', relation: '', mobile: '' }];
      const mid = `36(i)-${randomUUID().slice(0, 4)}`;
      const made = await call('/members', { method: 'POST', body: { name: 'No Phone Member', mid, shares: 1, mobile: '', guardians } });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      const member = data(made);
      assert.equal(member.mobile, null); assert.equal(member.userId, null); assert.equal(member.mid, mid); assert.equal(member.member_link, null);
      assert.deepEqual(member.guardians, [{ name: 'Md. Harun', relation: 'Guardian', mobile: '+8801000000990' }, { name: 'Second Contact', relation: null, mobile: null }]);
      assert.equal(await prisma.projectMembership.count({ where: { projectId: fund.id, memberId: member.id } }), 0);
      assert.equal((await call('/members', { method: 'POST', body: { name: 'Other Member', mid: mid.toUpperCase(), shares: 1 } })).status, 409, 'member IDs are unique, ignoring case');
      assert.equal((await call('/members', { method: 'POST', body: { name: 'Too Many', shares: 1, guardians: [...guardians, guardians[0], guardians[0]] } })).status, 400, 'at most three guardians');
      const found = data(await call(`/members?search=${encodeURIComponent(mid)}`));
      assert.ok(found.some((row) => row.id === member.id), 'the member list searches member IDs');

      // Adding a mobile later makes the login and lets the member in.
      const phoned = await call(`/members/${member.id}`, { method: 'PATCH', body: { mobile: `+880100${String(Date.now()).slice(-7)}` } });
      assert.equal(phoned.status, 200, JSON.stringify(phoned.body));
      assert.ok(data(phoned).userId);
      assert.equal(await prisma.projectMembership.count({ where: { projectId: fund.id, memberId: member.id, role: 'member', isActive: true } }), 1);
      const cleared = data(await call(`/members/${member.id}`, { method: 'PATCH', body: { mobile: '', guardians: [] } }));
      assert.equal(cleared.mobile, null); assert.deepEqual(cleared.guardians, []);
      assert.equal((await call(`/members/${member.id}/invitation/resend`, { method: 'POST' })).status, 400);

      // A payment from before the opening balance settles the due on its own date and leaves the account alone.
      const due = await prisma.due.findFirst({ where: { projectId: fund.id, status: { in: ['due', 'upcoming', 'partial'] }, member: { status: 'active' } }, orderBy: { dueDate: 'asc' } });
      assert.ok(due, 'the demo fund has an open due');
      const owed = due.amount + due.penaltyDue - due.paidAmount - due.penaltyPaid - due.waivedAmount;
      const account = await prisma.account.findFirst({ where: { projectId: fund.id }, orderBy: { balance: 'desc' } });
      const deposit = { member_id: due.memberId, schedule_ids: [due.scheduleId], account_id: account.id, amount: owed, method: 'cash', before_opening_balance: true, received_on: '2026-07-30' };
      assert.equal((await call('/deposits', { method: 'POST', body: { ...deposit, received_on: undefined } })).status, 400, 'the payment date is required');
      assert.equal((await call('/deposits', { method: 'POST', body: deposit, headers: { 'x-role': 'accountant' } })).status, 403, 'only an owner or admin records past payments');
      const paid = await call('/deposits', { method: 'POST', body: deposit });
      assert.equal(paid.status, 201, JSON.stringify(paid.body));
      assert.equal(data(paid).before_opening_balance, true); assert.equal(data(paid).status, 'confirmed');
      assert.equal((await prisma.account.findUnique({ where: { id: account.id } })).balance, account.balance, 'the account does not move');
      assert.equal(await prisma.accountTransaction.count({ where: { referenceType: 'deposit', referenceId: data(paid).id } }), 0);
      const settled = await prisma.due.findUnique({ where: { id: due.id } });
      assert.equal(settled.status, 'paid'); assert.equal(settled.paidAt.toISOString().slice(0, 10), '2026-07-30');
      const saved = await prisma.deposit.findUnique({ where: { id: data(paid).id } });
      assert.equal(saved.beforeOpeningBalance, true); assert.equal(saved.createdAt.toISOString().slice(0, 10), '2026-07-30');
      const receipt = await prisma.receipt.findFirst({ where: { depositId: saved.id } });
      assert.equal(receipt.issuedAt.toISOString().slice(0, 10), '2026-07-30');
      assert.equal(await prisma.notification.count({ where: { projectId: fund.id, entityId: receipt.id } }), 0, 'members are not notified about old payments');

      // A past expense is recorded as paid on its date without taking money from the account.
      const expense = { title: 'Pilling vetting', amount: 200000, category: 'services', account_id: account.id, expense_date: '2026-12-02', before_opening_balance: true };
      assert.equal((await call('/expenses', { method: 'POST', body: expense, headers: { 'x-role': 'accountant' } })).status, 403);
      assert.equal((await call('/expenses', { method: 'POST', body: { ...expense, expense_date: undefined } })).status, 400, 'the paid date is required');
      const spent = await call('/expenses', { method: 'POST', body: expense });
      assert.equal(spent.status, 201, JSON.stringify(spent.body));
      assert.equal(data(spent).status, 'paid'); assert.equal(data(spent).beforeOpeningBalance, true);
      assert.equal(new Date(data(spent).paidAt).toISOString().slice(0, 10), '2026-12-02');
      assert.equal((await prisma.account.findUnique({ where: { id: account.id } })).balance, account.balance);

      // Undoing either one moves nothing in the account; the due opens again.
      const undoKey = () => ({ reason: 'Entered twice by mistake', request_key: randomUUID() });
      const undoneExpense = await call(`/reversals/expense/${data(spent).id}`, { method: 'POST', body: undoKey() });
      assert.equal(undoneExpense.status, 200, JSON.stringify(undoneExpense.body));
      assert.equal((await prisma.expense.findUnique({ where: { id: data(spent).id } })).status, 'reversed');
      const undoneDeposit = await call(`/reversals/deposit/${saved.id}`, { method: 'POST', body: undoKey() });
      assert.equal(undoneDeposit.status, 200, JSON.stringify(undoneDeposit.body));
      assert.notEqual((await prisma.due.findUnique({ where: { id: due.id } })).status, 'paid');
      assert.equal((await prisma.account.findUnique({ where: { id: account.id } })).balance, account.balance);

      // An ordinary expense still comes out of the account.
      const ordinary = await call('/expenses', { method: 'POST', body: { ...expense, title: 'Clearing charge', amount: 10, before_opening_balance: false } });
      assert.equal(ordinary.status, 201, JSON.stringify(ordinary.body));
      assert.equal((await prisma.account.findUnique({ where: { id: account.id } })).balance, account.balance - 10);
    } finally {
      server.close();
    }
  } finally {
    await prisma.$disconnect();
  }
});
