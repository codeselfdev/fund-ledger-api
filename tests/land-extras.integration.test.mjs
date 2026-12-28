import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';

const url = process.env.LAND_TEST_DATABASE_URL; // a disposable, migrated database
process.env.DATABASE_URL = url ?? 'postgresql://unused:unused@127.0.0.1:1/unused';
process.env.JWT_SECRET ??= 'disposable-land-test';
process.env.UPLOAD_STORAGE = 'local';
process.env.UPLOAD_LOCAL_DIR ??= '/tmp/land-test-uploads';
process.env.LAND_DEVELOPMENT_ENABLED = 'true';

test('investor exit, the unit lottery, handover and the generated letters work on a real database', { skip: !url }, async () => {
  const { prisma } = await import('../dist/core/prisma/client.js');
  const { parseArgs, run } = await import('../dist/scripts/seed-presentation-demo.js');
  const { landRouter } = await import('../dist/modules/land/land.routes.js');
  const { errorHandler } = await import('../dist/core/http/error-handler.js');
  try {
    await run(parseArgs(['--owner-email=o@example.com', '--member-email=m@example.com', '--investor-email=i@example.com', '--only=land_development', '--apply']), () => {});
    const tenant = await prisma.tenant.findUnique({ where: { slug: 'fund-nesta-presentation' } });
    const land = await prisma.project.findFirst({ where: { tenantId: tenant.id, projectType: 'land_development', isActive: true } });
    const owner = await prisma.projectMembership.findFirst({ where: { projectId: land.id, role: 'owner' } });
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.auth = { sessionId: 's', tenantId: tenant.id, projectId: land.id, userId: req.header('x-user') ?? owner.userId, roles: (req.header('x-role') ?? 'owner').split(','), memberId: req.header('x-member') ?? null, memberIds: [] }; next(); });
    app.use('/land', landRouter); app.use(errorHandler);
    const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/land`;
    const call = async (path, { method = 'GET', body, headers = {} } = {}) => {
      const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
      const type = res.headers.get('content-type') ?? '';
      return { status: res.status, body: type.includes('pdf') ? Buffer.from(await res.arrayBuffer()) : await res.json() };
    };
    const data = (r) => r.body.data ?? r.body;
    try {
      const overview = data(await call('/overview'));
      const demoTransfers = data(await call('/transfers'));
      assert.deepEqual(demoTransfers.map((t) => t.status).sort(), ['completed', 'requested'], 'the demo has a completed transfer and a waiting request');
      const waitingSellers = new Set(demoTransfers.filter((t) => t.status === 'requested').map((t) => t.seller.id));
      const clear = overview.members.find((m) => m.outstanding === 0 && m.shares >= 2 && !waitingSellers.has(m.member_id)), owing = overview.members.find((m) => m.outstanding > 0);
      assert.ok(clear && owing, 'the demo has an investor with nothing due and one who owes');
      const login = await prisma.projectMembership.findFirst({ where: { projectId: land.id, role: 'member' } });
      const investorHeaders = { 'x-role': 'member', 'x-user': login.userId, 'x-member': clear.member_id };

      // An investor asks to sell one share; a second request waits for the first.
      const asked = await call('/transfers/request', { method: 'POST', body: { shares: 1, asking_price: 500_000, note: 'Moving abroad' }, headers: investorHeaders });
      assert.equal(asked.status, 201, JSON.stringify(asked.body)); assert.equal(data(asked).status, 'requested');
      assert.equal((await call('/transfers/request', { method: 'POST', body: { shares: 1 }, headers: investorHeaders })).status, 409);
      assert.equal((await call(`/transfers/${data(asked).id}/cancel`, { method: 'POST', headers: { 'x-role': 'member', 'x-user': 'someone-else' } })).status, 403);

      // The admin approves a new person as buyer; the fee goes to the bank account as project income.
      const bank = await prisma.account.findFirst({ where: { projectId: land.id, type: 'bank' } });
      const moved = Math.floor(clear.contributed / clear.shares);
      const completeBody = { shares: 1, invested_amount: moved, price: 500_000, buyer: { kind: 'new', name: 'Rumana Akter', mobile: '01799000111', email: 'rumana@example.com' },
        fee_amount: 10_000, fee_paid_by: 'buyer', fee_account_id: bank.id, transferred_on: '2026-12-20', request_key: '7a0b9f1e-3c55-4d1e-9d2a-0d5f1f0e6a11' };
      const done = await call(`/transfers/${data(asked).id}/complete`, { method: 'POST', body: completeBody });
      assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(data(done).status, 'completed'); assert.equal(data(done).buyer.name, 'Rumana Akter');
      assert.equal((await call(`/transfers/${data(asked).id}/complete`, { method: 'POST', body: completeBody })).status, 200, 'the same request key is answered again, not applied twice');
      const buyer = await prisma.member.findFirst({ where: { projectId: land.id, mobile: '+8801799000111' } });
      assert.equal(buyer.shares, 1);
      assert.ok(await prisma.projectMembership.findFirst({ where: { projectId: land.id, memberId: buyer.id, role: 'member' } }), 'the new investor can sign in to the land project');
      assert.equal((await prisma.member.findUnique({ where: { id: clear.member_id } })).shares, clear.shares - 1);
      const fee = await prisma.accountTransaction.findFirst({ where: { projectId: land.id, referenceType: 'income', incomeSource: { startsWith: 'Stake transfer fee', contains: 'Rumana Akter' } } });
      assert.equal(fee.amount, 10_000);
      const after = data(await call('/overview'));
      assert.equal(after.members.find((m) => m.member_id === clear.member_id).contributed, clear.contributed - moved);
      assert.equal(after.members.find((m) => m.member_id === buyer.id).contributed, moved);
      assert.equal(after.profit.invested, overview.profit.invested, 'a transfer moves investment, it adds none');
      assert.equal(after.summary.money.other_income, overview.summary.money.other_income + 10_000);
      assert.ok(await prisma.notification.count({ where: { projectId: land.id, type: 'land.transfer_completed' } }) >= 1);

      // Someone with unpaid calls can't hand over their stake.
      const blocked = await call('/transfers', { method: 'POST', body: { ...completeBody, seller_member_id: owing.member_id, buyer: { kind: 'existing', member_id: buyer.id }, fee_amount: 0, request_key: '7a0b9f1e-3c55-4d1e-9d2a-0d5f1f0e6a12' } });
      assert.equal(blocked.status, 400); assert.match(JSON.stringify(blocked.body), /still owes/);

      // Handing over the whole stake ends the seller's investor role and sign-in; the investment moves, their history stays.
      const whole = await call('/transfers', { method: 'POST', body: { seller_member_id: buyer.id, shares: 1, invested_amount: moved, buyer: { kind: 'existing', member_id: clear.member_id },
        fee_amount: 0, transferred_on: '2026-12-21', request_key: '7a0b9f1e-3c55-4d1e-9d2a-0d5f1f0e6a13' } });
      assert.equal(whole.status, 201, JSON.stringify(whole.body));
      const gone = await prisma.member.findUnique({ where: { id: buyer.id } });
      assert.equal(gone.status, 'inactive');
      assert.equal((await prisma.projectMembership.findFirst({ where: { projectId: land.id, memberId: buyer.id, role: 'member' } })).isActive, false, 'the former investor can no longer sign in as one');
      const back = data(await call('/overview'));
      assert.equal(back.members.find((m) => m.member_id === clear.member_id).contributed, clear.contributed, 'the investment came back with the stake');
      assert.equal(back.members.some((m) => m.member_id === buyer.id), false);
      assert.equal(data(await call('/transfers')).filter((t) => t.seller.id === buyer.id || t.buyer?.id === buyer.id).length, 2, 'both transfers stay on record');

      // Units: add a run of units, draw, undo, draw again and hand one over.
      const categories = data(await call('/share-categories'));
      const sales = data(await call('/sales')).filter((s) => s.status === 'active' && s.category);
      const existing = data(await call('/units'));
      const category = categories.find((c) => sales.some((s) => s.category.id === c.id && s.shares > s.units.length) && !existing.units.some((u) => u.category_id === c.id));
      assert.ok(category, 'a category whose buyers still need units');
      const tickets = sales.filter((s) => s.category.id === category.id).reduce((n, s) => n + s.shares - s.units.length, 0);
      const labels = Array.from({ length: tickets + 2 }, (_, i) => `T-${String(i + 1).padStart(2, '0')}`);
      assert.equal((await call('/units', { method: 'POST', body: { category_id: category.id, labels, floor: 'Ground' } })).status, 201);
      assert.equal((await call('/units', { method: 'POST', body: { category_id: category.id, labels: ['t-01'] } })).status, 409);
      assert.equal((await call('/draws', { method: 'POST', body: { category_id: category.id }, headers: { 'x-role': 'member', 'x-user': 'x' } })).status, 403);
      const drawn = await call('/draws', { method: 'POST', body: { category_id: category.id } });
      assert.equal(drawn.status, 201, JSON.stringify(drawn.body)); assert.equal(data(drawn).allotted, tickets); assert.deepEqual(data(drawn).waiting, []);
      assert.equal((await call('/draws', { method: 'POST', body: { category_id: category.id } })).status, 400, 'every buyer of the category already has units');
      assert.equal((await call(`/draws/${data(drawn).draw_id}/undo`, { method: 'POST' })).status, 200);
      assert.equal(data(await call('/units')).units.filter((u) => u.category_id === category.id && u.sale_id).length, 0);
      const redrawn = data(await call('/draws', { method: 'POST', body: { category_id: category.id } }));
      assert.notEqual(redrawn.seed, data(drawn).seed);
      const allotted = redrawn.units.find((u) => u.category_id === category.id && u.sale_id);
      assert.equal((await call(`/units/${allotted.id}/handover`, { method: 'POST', body: { handed_over_on: '2026-12-24', note: 'Keys and meter readings handed over' } })).status, 200);
      assert.equal((await call(`/draws/${redrawn.draw_id}/undo`, { method: 'POST' })).status, 400, 'a lottery with a handed-over unit stays');

      // Free shares: an investor asks for a share in their own name; only the owner or an admin approves it.
      const isPdfOnly = (r) => r.status === 200 && r.body.subarray(0, 5).toString() === '%PDF-';
      const open = data(await call('/share-categories')).find((c) => c.available_shares >= 2);
      assert.ok(open, 'a category with shares left');
      const before = data(await call('/overview')).summary.share_sale.free_shares;
      const claim = await call('/sales/claim', { method: 'POST', body: { category_id: open.id, shares: 1, note: 'For my parents' }, headers: investorHeaders });
      assert.equal(claim.status, 201, JSON.stringify(claim.body)); assert.equal(data(claim).status, 'requested'); assert.equal(data(claim).total_amount, 0);
      assert.equal((await call(`/sales/${data(claim).id}/approve-claim`, { method: 'POST', headers: investorHeaders })).status, 403);
      const approved = await call(`/sales/${data(claim).id}/approve-claim`, { method: 'POST' });
      assert.equal(approved.status, 200, JSON.stringify(approved.body)); assert.equal(data(approved).status, 'active');
      assert.equal(data(await call('/overview')).summary.share_sale.free_shares, before + 1);
      assert.ok(isPdfOnly(await call(`/sales/${data(claim).id}/agreement.pdf`)), 'the investor gets a share confirmation');
      assert.equal(data(await call('/share-categories')).find((c) => c.id === open.id).available_shares, open.available_shares - 1);
      const second = data(await call('/sales/claim', { method: 'POST', body: { category_id: open.id, shares: 1 }, headers: investorHeaders }));
      assert.equal((await call(`/sales/${second.id}/decline-claim`, { method: 'POST', body: { reason: 'One free flat per investor' } })).status, 200);
      assert.equal(data(await call(`/sales/${second.id}`)).status, 'cancelled');
      assert.equal((await call('/sales', { method: 'POST', body: { category_id: open.id, investor_member_id: clear.member_id, shares: 1, price_per_share: 0, sale_date: '2026-12-26' }, headers: { 'x-role': 'accountant' } })).status, 403, 'only the owner or an admin gives free shares');
      const full = data(await call('/share-categories')).find((c) => c.available_shares === 0);
      if (full) assert.equal((await call('/sales/claim', { method: 'POST', body: { category_id: full.id, shares: 1 }, headers: investorHeaders })).status, 400);

      // A price rise: the category shows today's price and the next one.
      const steps = [{ starts_on: '2026-01-01', price: category.asking_price + 50_000 }, { starts_on: '2099-01-01', price: category.asking_price + 90_000 }];
      const priced = await call(`/share-categories/${category.id}`, { method: 'PATCH', body: { price_steps: steps } });
      assert.equal(priced.status, 200, JSON.stringify(priced.body));
      assert.equal(data(priced).current_price, category.asking_price + 50_000);
      assert.deepEqual(data(priced).next_price, steps[1]);

      // Letters: real PDFs, each for the right people.
      const { writeFileSync } = await import('node:fs'); let saved = 0;
      const isPdf = (r) => { const pdf = r.status === 200 && r.body.subarray(0, 5).toString() === '%PDF-'; if (pdf && process.env.SAVE_PDF_DIR) writeFileSync(`${process.env.SAVE_PDF_DIR}/letter-${++saved}.pdf`, r.body); return pdf; };
      assert.ok(isPdf(await call(`/sales/${allotted.sale_id}/agreement.pdf`)));
      assert.ok(isPdf(await call(`/sales/${allotted.sale_id}/allotment-letter.pdf`)));
      assert.ok(isPdf(await call(`/units/${allotted.id}/possession-letter.pdf`)));
      const noUnits = sales.find((s) => s.category.id !== category.id && !existing.units.some((u) => u.sale_id === s.id));
      if (noUnits) assert.equal((await call(`/sales/${noUnits.id}/allotment-letter.pdf`)).status, 400);
      assert.ok(isPdf(await call(`/investors/${clear.member_id}/statement.pdf`, { headers: investorHeaders })));
      assert.equal((await call(`/investors/${owing.member_id}/statement.pdf`, { headers: investorHeaders })).status, 403);
      assert.equal((await call('/lender-summary.pdf', { headers: investorHeaders })).status, 403);
      assert.ok(isPdf(await call('/lender-summary.pdf')));
    } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  } finally { await prisma.$disconnect(); }
});
