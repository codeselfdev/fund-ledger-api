import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';

const database = process.env.OPENING_INVESTMENT_TEST_DATABASE_URL; // a disposable, migrated database
process.env.DATABASE_URL = database ?? 'postgresql://unused:unused@127.0.0.1:1/unused';
process.env.JWT_SECRET ??= 'opening-investment-test-secret';

test('an investor added with money already put in lands as paid in the "Initial opening investment" call, with no balance change', { skip: !database }, async t => {
  const { prisma } = await import('../dist/core/prisma/client.js');
  const { createApp } = await import('../dist/app.js');
  const { signAccessToken, hashToken } = await import('../dist/core/security/jwt.js');
  const tenant = await prisma.tenant.create({ data: { name: 'Synthetic land group', slug: `opening-invest-${randomUUID()}` } });
  await prisma.tenantSubscription.create({ data: { tenantId: tenant.id, package: 'business', status: 'active', billingCycle: 'monthly',
    currentPeriodStartAt: new Date(Date.now() - 86400000), currentPeriodEndAt: new Date(Date.now() + 30 * 86400000) } });
  // A login is an identity with a membership per organization; sessions and roles use the membership id.
  const login = async (name, mobile) => prisma.tenantUser.create({ data: { tenantId: tenant.id, userId: (await prisma.user.create({ data: { name, mobile } })).id } });
  const owner = await login('Synthetic owner', '+8801711000001'), accountant = await login('Synthetic accountant', '+8801711000002');
  const project = await prisma.project.create({ data: { tenantId: tenant.id, name: 'Synthetic land', totalShares: 100, projectType: 'land_development' } });
  await prisma.projectMembership.create({ data: { tenantId: tenant.id, projectId: project.id, userId: owner.id, role: 'owner' } });
  await prisma.projectMembership.create({ data: { tenantId: tenant.id, projectId: project.id, userId: accountant.id, role: 'accountant' } });
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  async function tokenFor(user) {
    const id = randomUUID(), token = signAccessToken({ tenantId: tenant.id, userId: user.id, sessionId: id });
    await prisma.session.create({ data: { id, tenantId: tenant.id, userId: user.id, activeProjectId: project.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86400000) } });
    return token;
  }
  const ownerToken = await tokenFor(owner), accountantToken = await tokenFor(accountant);
  async function request(path, method = 'GET', body, bearer = ownerToken) {
    const response = await fetch(base + path, { method, headers: { Authorization: `Bearer ${bearer}`, 'x-project-id': project.id, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, ...(await response.json()) };
  }
  try {
    await t.test('without a bank or cash account the investor is not created and the reason says what to add', async () => {
      const refused = await request('/members', 'POST', { name: 'Synthetic investor zero', mobile: '+8801711000010', shares: 1, invested_amount: 100000 });
      assert.equal(refused.status, 400, JSON.stringify(refused));
      assert.match(JSON.stringify(refused), /bank or cash account first/);
      assert.equal(await prisma.member.count({ where: { projectId: project.id } }), 0, 'nothing is half-created');
    });

    const account = await prisma.account.create({ data: { tenantId: tenant.id, projectId: project.id, name: 'Synthetic bank', type: 'bank', balance: 2500000, isDefault: true } });
    let callId;
    await t.test('the first investor creates the opening call; their money is a confirmed receipt on its own date', async () => {
      const created = await request('/members', 'POST', { name: 'Synthetic investor one', mobile: '+8801711000011', shares: 2, invested_amount: 500000, invested_on: '2026-03-01' });
      assert.equal(created.status, 201, JSON.stringify(created));
      const opening = created.data.opening_contribution;
      assert.equal(opening.schedule_name, 'Initial opening investment');
      assert.equal(opening.amount, 500000);
      callId = opening.schedule_id;
      const schedule = await prisma.schedule.findUnique({ where: { id: callId } });
      assert.equal(schedule.purpose, 'contribution', 'it is an ordinary investment call, so stakes and statements count it');
      assert.equal(schedule.totalAmount, 500000);
      const due = await prisma.due.findFirst({ where: { scheduleId: callId, memberId: created.data.id } });
      assert.equal(due.status, 'paid'); assert.equal(due.paidAmount, 500000);
      const deposit = await prisma.deposit.findUnique({ where: { id: opening.deposit_id }, include: { receipt: true } });
      assert.equal(deposit.status, 'confirmed'); assert.equal(deposit.beforeOpeningBalance, true);
      assert.equal(deposit.createdAt.toISOString().slice(0, 10), '2026-03-01');
      assert.ok(deposit.receipt, 'a receipt is issued');
      assert.equal((await prisma.account.findUnique({ where: { id: account.id } })).balance, 2500000, 'already in the bank: no balance change');
      assert.equal(await prisma.accountTransaction.count({ where: { projectId: project.id } }), 0);
    });

    await t.test('later investors join the same opening call, and the call list shows it paid in full', async () => {
      const second = await request('/members', 'POST', { name: 'Synthetic investor two', mobile: '+8801711000012', shares: 1, invested_amount: 300000, invested_on: '2026-02-10' });
      assert.equal(second.status, 201, JSON.stringify(second));
      assert.equal(second.data.opening_contribution.schedule_id, callId);
      const none = await request('/members', 'POST', { name: 'Synthetic investor three', mobile: '+8801711000013', shares: 1 });
      assert.equal(none.status, 201, JSON.stringify(none));
      assert.equal(none.data.opening_contribution, null, 'no amount, no opening entry');
      const calls = await request('/land/calls');
      assert.equal(calls.status, 200, JSON.stringify(calls));
      const rows = Array.isArray(calls.data) ? calls.data : calls.data.calls;
      const call = rows.find(row => row.id === callId);
      assert.equal(call.name, 'Initial opening investment');
      assert.equal(call.paid, 800000); assert.equal(call.outstanding, 0); assert.equal(call.members, 2);
      assert.equal(await prisma.schedule.count({ where: { projectId: project.id } }), 1, 'only one opening call');
    });

    await t.test('only an owner or admin records money from before; a future date is refused', async () => {
      const accountantTry = await request('/members', 'POST', { name: 'Synthetic investor four', mobile: '+8801711000014', shares: 1, invested_amount: 100000 }, accountantToken);
      assert.equal(accountantTry.status, 403, JSON.stringify(accountantTry));
      const future = await request('/members', 'POST', { name: 'Synthetic investor five', mobile: '+8801711000015', shares: 1, invested_amount: 100000, invested_on: '2099-01-01' });
      assert.equal(future.status, 400, JSON.stringify(future));
      assert.equal(await prisma.member.count({ where: { projectId: project.id, name: { in: ['Synthetic investor four', 'Synthetic investor five'] } } }), 0);
    });
  } finally {
    server.close();
    await prisma.tenant.delete({ where: { id: tenant.id } }).catch(() => undefined);
    await prisma.$disconnect();
  }
});
