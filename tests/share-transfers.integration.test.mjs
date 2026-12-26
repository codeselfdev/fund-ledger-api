import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import express from 'express';

const url = process.env.SHARE_TRANSFER_TEST_DATABASE_URL; // a disposable, migrated database
process.env.DATABASE_URL = url ?? 'postgresql://unused:unused@127.0.0.1:1/unused';
process.env.JWT_SECRET ??= 'disposable-share-transfer-test';
process.env.UPLOAD_STORAGE = 'local';
process.env.UPLOAD_LOCAL_DIR ??= '/tmp/share-transfer-test-uploads';

test('fund shareholders transfer part or all of their shares, with installments, fees, requests and past records', { skip: !url }, async () => {
  const { prisma } = await import('../dist/core/prisma/client.js');
  const { parseArgs, run } = await import('../dist/scripts/seed-presentation-demo.js');
  const { shareTransfersRouter } = await import('../dist/modules/members/share-transfers.routes.js');
  const { errorHandler } = await import('../dist/core/http/error-handler.js');
  try {
    await run(parseArgs(['--owner-email=o@example.com', '--member-email=m@example.com', '--only=fund_shares', '--apply']), () => {});
    const tenant = await prisma.tenant.findUnique({ where: { slug: 'fund-nesta-presentation' } });
    const fund = await prisma.project.findFirst({ where: { tenantId: tenant.id, projectType: 'fund_shares', isActive: true } });
    const scope = { tenantId: tenant.id, projectId: fund.id };
    const owner = await prisma.projectMembership.findFirst({ where: { projectId: fund.id, role: 'owner', isActive: true } });
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => {
      const roles = (req.header('x-role') ?? 'owner').split(',');
      req.auth = { sessionId: 's', ...scope, userId: req.header('x-user') ?? owner.userId, roles, builtinRoles: roles, memberId: req.header('x-member') ?? null, memberIds: [] };
      next();
    });
    app.use('/share-transfers', shareTransfersRouter); app.use(errorHandler);
    const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/share-transfers`;
    const call = async (path, { method = 'GET', body, headers = {} } = {}) => {
      const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json() };
    };
    const data = (r) => r.body.data ?? r.body;
    const owed = async (memberId) => (await prisma.due.findMany({ where: { ...scope, memberId } })).reduce((n, d) => n + Math.max(0, d.amount - d.paidAmount - d.waivedAmount), 0);
    const pending = ['submitted', 'pending_accountant', 'pending_accountant', 'pending_approver'];
    try {
      // The demo fund holds one share per member: give a few members more, within a larger share total.
      await prisma.project.update({ where: { id: fund.id }, data: { totalShares: { increment: 12 } } });
      const holderLogin = await prisma.projectMembership.findFirst({ where: { projectId: fund.id, role: 'member', isActive: true, memberId: { not: null }, member: { status: 'active' } } });
      await prisma.member.update({ where: { id: holderLogin.memberId }, data: { shares: { increment: 3 } } });
      const seed = await prisma.member.findMany({ where: { ...scope, status: 'active', id: { not: holderLogin.memberId } }, orderBy: { createdAt: 'asc' } });
      await prisma.member.update({ where: { id: seed[0].id }, data: { shares: { increment: 3 } } });
      for (const m of seed.slice(1)) {
        const open = (await prisma.due.findMany({ where: { ...scope, memberId: m.id } })).some((d) => d.amount - d.paidAmount - d.waivedAmount > 0);
        if (open && !(await prisma.deposit.count({ where: { ...scope, memberId: m.id, status: { in: ['submitted', 'pending_accountant', 'pending_approver'] } } }))) { await prisma.member.update({ where: { id: m.id }, data: { shares: { increment: 2 } } }); break; }
      }
      const fundNow = await prisma.project.findUnique({ where: { id: fund.id } });
      const members = await prisma.member.findMany({ where: { ...scope, status: 'active' }, orderBy: { createdAt: 'asc' } });
      const noPending = async (m) => !(await prisma.deposit.count({ where: { ...scope, memberId: m.id, status: { in: pending } } }));
      const today = new Date().toISOString().slice(0, 10);
      const account = await prisma.account.findFirst({ where: scope, orderBy: { balance: 'desc' } });

      // 1. One of several shares to a new person without a mobile; installments stay with the seller.
      const seller = members.find((m) => m.id === seed[0].id);
      assert.ok(seller, 'the demo fund has a member with several shares');
      const sellerOwed = await owed(seller.id);
      const first = await call('/', { method: 'POST', body: { seller_member_id: seller.id, shares: 1, transferred_on: today, price: 650000, request_key: randomUUID(),
        buyer: { kind: 'new', name: 'Guardian Kept Buyer', mobile: '', mid: `T-${randomUUID().slice(0, 4)}`, guardians: [{ name: 'Md. Harun', relation: 'Father', mobile: '+8801700000990' }] } } });
      assert.equal(first.status, 201, JSON.stringify(first.body));
      const t1 = data(first);
      assert.equal(t1.status, 'completed'); assert.equal(t1.dues_to, 'seller'); assert.equal(t1.moved_due, 0); assert.equal(t1.price, 650000);
      assert.equal((await prisma.member.findUnique({ where: { id: seller.id } })).shares, seller.shares - 1);
      const newBuyer = await prisma.member.findUnique({ where: { id: t1.buyer.id } });
      assert.equal(newBuyer.shares, 1); assert.equal(newBuyer.mobile, null); assert.equal(newBuyer.userId, null); assert.equal(newBuyer.guardians.length, 1);
      assert.equal(await owed(seller.id), sellerOwed, 'the seller keeps the unpaid installments'); assert.equal(await owed(newBuyer.id), 0);
      assert.equal((await prisma.project.findUnique({ where: { id: fund.id } })).totalShares, fundNow.totalShares, 'a transfer never changes the share total');

      // 2. Unpaid installments move with the shares; the total owed is unchanged and a fee goes to the account as income.
      const owing = [];
      for (const m of members) if (m.id !== seller.id && m.shares >= 2 && await owed(m.id) > 0 && await noPending(m)) owing.push(m);
      assert.ok(owing.length, 'the demo fund has a member with several shares who owes');
      const from = owing[0], to = members.find((m) => m.id !== from.id && m.id !== seller.id);
      const before = { from: await owed(from.id), to: await owed(to.id), balance: account.balance };
      const key = randomUUID();
      const body = { seller_member_id: from.id, shares: 1, transferred_on: today, dues_to: 'buyer', fee_amount: 5000, fee_paid_by: 'buyer', fee_account_id: account.id, request_key: key, buyer: { kind: 'existing', member_id: to.id } };
      assert.equal((await call('/', { method: 'POST', body, headers: { 'x-role': 'accountant' } })).status, 403, 'only the owner or an admin completes a transfer');
      const second = await call('/', { method: 'POST', body });
      assert.equal(second.status, 201, JSON.stringify(second.body));
      const t2 = data(second);
      assert.ok(t2.moved_due > 0);
      assert.equal(await owed(from.id), before.from - t2.moved_due); assert.equal(await owed(to.id), before.to + t2.moved_due);
      assert.equal((await prisma.account.findUnique({ where: { id: account.id } })).balance, before.balance + 5000);
      assert.equal(await prisma.accountTransaction.count({ where: { ...scope, referenceType: 'income', incomeSource: { startsWith: 'Share transfer fee' } } }), 1);
      const replay = await call('/', { method: 'POST', body });
      assert.equal(data(replay).id, t2.id, 'a retry with the same key does not transfer twice');
      assert.equal((await prisma.account.findUnique({ where: { id: account.id } })).balance, before.balance + 5000);

      // 3. A shareholder asks to sell; the owner completes it with a buyer, or declines it.
      const member = await prisma.projectMembership.findFirst({ where: { id: holderLogin.id }, include: { member: true } });
      assert.ok(member, 'the demo fund has a shareholder login with several shares');
      const asHolder = { 'x-role': 'member', 'x-user': member.userId, 'x-member': member.memberId };
      assert.equal((await call('/request', { method: 'POST', body: { shares: member.member.shares + 1 }, headers: asHolder })).status, 400);
      const asked = await call('/request', { method: 'POST', body: { shares: 1, asking_price: 700000, note: 'Need money for a family wedding' }, headers: asHolder });
      assert.equal(asked.status, 201, JSON.stringify(asked.body)); assert.equal(data(asked).status, 'requested');
      assert.equal((await call('/request', { method: 'POST', body: { shares: 1 }, headers: asHolder })).status, 409, 'one waiting request at a time');
      const mine = data(await call('/', { headers: asHolder }));
      assert.ok(mine.every((row) => row.seller.id === member.memberId || row.buyer?.id === member.memberId), 'a shareholder only sees their own transfers');
      const done = await call(`/${data(asked).id}/complete`, { method: 'POST', body: { shares: 1, transferred_on: today, request_key: randomUUID(), buyer: { kind: 'existing', member_id: to.id } } });
      assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(data(done).price, 700000, 'the asking price is kept');
      const again = data(await call('/request', { method: 'POST', body: { shares: 1 }, headers: asHolder }));
      assert.equal((await call(`/${again.id}/reject`, { method: 'POST', body: { reason: 'Find a buyer first' } })).status, 200);
      const third = data(await call('/request', { method: 'POST', body: { shares: 1 }, headers: asHolder }));
      assert.equal((await call(`/${third.id}/cancel`, { method: 'POST', headers: asHolder })).status, 200);
      assert.equal((await call(`/${third.id}/complete`, { method: 'POST', body: { shares: 1, transferred_on: today, request_key: randomUUID(), buyer: { kind: 'existing', member_id: to.id } } })).status, 409);

      // 4. Every share: refused while the seller owes and keeps the installments; allowed for a clear seller, who leaves.
      const debtor = owing.find((m) => m.id !== from.id) ?? from;
      const debtorNow = await prisma.member.findUnique({ where: { id: debtor.id } });
      const blocked = await call('/', { method: 'POST', body: { seller_member_id: debtor.id, shares: debtorNow.shares, transferred_on: today, request_key: randomUUID(), buyer: { kind: 'existing', member_id: to.id } } });
      assert.equal(blocked.status, 409); assert.match(JSON.stringify(blocked.body), /still has a balance/);
      assert.equal((await prisma.member.findUnique({ where: { id: debtor.id } })).shares, debtorNow.shares, 'nothing moved');
      let clear = null;
      for (const m of await prisma.member.findMany({ where: { ...scope, status: 'active', id: { notIn: [to.id, seller.id, from.id] } } })) {
        const roles = await prisma.projectMembership.count({ where: { projectId: fund.id, memberId: m.id, isActive: true, role: { not: 'member' } } });
        const advance = await prisma.deposit.count({ where: { ...scope, memberId: m.id, status: 'confirmed', allocate: 'advance' } });
        if (!roles && !advance && await owed(m.id) === 0 && await noPending(m)) { clear = m; break; }
      }
      if (clear) {
        const out = await call('/', { method: 'POST', body: { seller_member_id: clear.id, shares: clear.shares, transferred_on: today, request_key: randomUUID(), buyer: { kind: 'existing', member_id: to.id } } });
        assert.equal(out.status, 201, JSON.stringify(out.body));
        const left = await prisma.member.findUnique({ where: { id: clear.id } });
        assert.equal(left.shares, 0); assert.equal(left.status, 'inactive');
        assert.equal(await prisma.projectMembership.count({ where: { projectId: fund.id, memberId: clear.id, role: 'member', isActive: true } }), 0);
      }

      // 5. A transfer from before Fund Nesta: the former owner is kept as history; nothing moves.
      const holder = await prisma.member.findUnique({ where: { id: to.id } });
      const past = await call('/past', { method: 'POST', body: { seller: { former_owner: { name: 'Former Owner Example' } }, buyer_member_id: holder.id, shares: 1, note: 'Ownership transfer list', request_key: randomUUID() } });
      assert.equal(past.status, 201, JSON.stringify(past.body));
      assert.equal(data(past).past_record, true); assert.equal(data(past).seller.status, 'inactive'); assert.equal(data(past).seller.shares, 0);
      assert.equal((await prisma.member.findUnique({ where: { id: holder.id } })).shares, holder.shares, 'a past record moves no shares');
      assert.equal((await call('/past', { method: 'POST', body: { seller: { former_owner: { name: 'Too Many' } }, buyer_member_id: holder.id, shares: holder.shares + 1, request_key: randomUUID() } })).status, 400);
      const history = data(await call(`/?member_id=${holder.id}`));
      assert.ok(history.some((row) => row.past_record) && history.some((row) => !row.past_record));
    } finally {
      server.close();
    }
  } finally {
    await prisma.$disconnect();
  }
});
