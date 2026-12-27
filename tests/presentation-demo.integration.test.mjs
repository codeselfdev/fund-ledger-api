import test from 'node:test';
import assert from 'node:assert/strict';

const url = process.env.PRESENTATION_TEST_DATABASE_URL; // a disposable, migrated database
process.env.DATABASE_URL = url ?? 'postgresql://unused:unused@127.0.0.1:1/unused';
process.env.JWT_SECRET ??= 'disposable-presentation-test';
process.env.UPLOAD_STORAGE = 'local';
process.env.INSTITUTE_ENABLED = 'true';
process.env.LAND_DEVELOPMENT_ENABLED = 'true';
const { PROJECTS, buildProject, parseArgs, run } = await import('../dist/scripts/seed-presentation-demo.js');
const { takaInWords } = await import('../dist/scripts/presentation-demo/slips.js');
const team = { people: { owner: 'o', accountant: 'a', approver: 'p', demoMember: 'm' }, teachers: [1, 2, 3, 4, 5].map(n => ({ id: `t${n}`, name: `T${n}` })) };
const sum = (rows, pick) => rows.reduce((n, r) => n + pick(r), 0);

test('every project builds and balances on awkward days, with nothing dated in the future', () => {
  for (const now of ['2026-12-24T12:00:00Z', '2026-12-31T18:05:00Z', '2027-01-31T10:00:00Z', '2028-02-29T06:00:00Z', '2027-03-01T01:00:00Z', '2027-05-15T20:00:00Z', '2027-06-04T09:00:00Z']) {
    for (const spec of PROJECTS) {
      const { ctx } = buildProject(spec, 'tenant', 'project', team, new Date(now)), label = `${spec.type} on ${now}`;
      for (const model of ['deposit', 'expense', 'accountTransaction', 'businessDocument', 'billingPayment', 'payrollAttendance', 'instituteFeePayment'])
        for (const row of ctx.rows.list(model)) assert.ok(+row.createdAt <= +new Date(now), `${label}: future ${model}`);
      for (const due of ctx.rows.list('due')) assert.equal(due.paidAmount + due.penaltyPaid, sum(ctx.rows.list('depositAllocation').filter(a => a.dueId === due.id), a => a.amount), label);
    }
  }
});

test('member-funded projects show 36 members (6 investors on land), six installments and every payment state, each with an attachment', () => {
  for (const spec of PROJECTS.filter(p => p.memberPortal)) {
    const land = spec.type === 'land_development', size = land ? 6 : 36;
    const { ctx } = buildProject(spec, 'tenant', 'project', team, new Date('2026-12-24T12:00:00Z')), members = ctx.rows.list('member'), deposits = ctx.rows.list('deposit'), dues = ctx.rows.list('due');
    assert.equal(members.length, size, spec.type); assert.equal(new Set(members.map(m => m.mobile)).size, size);
    assert.ok(members.every(m => /^\+88010\d{8}$/.test(m.mobile)), 'numbers use an unassigned operator prefix');
    assert.equal(ctx.rows.list('schedule').length, 6); assert.equal(dues.length, size * 6);
    assert.ok(deposits.every(d => ctx.rows.list('upload').some(u => u.id === d.proofFileId)));
    // The small land group shows approval and a bounced cheque; the accountant's first check is shown in the 36-member projects.
    assert.deepEqual([...new Set(deposits.map(d => d.status))].sort(), land ? ['confirmed', 'pending_approver', 'rejected'] : ['confirmed', 'pending_accountant', 'pending_approver', 'rejected']);
    assert.deepEqual([...new Set(dues.map(d => d.status))].sort(), ['overdue', 'paid', 'partial', 'upcoming']);
    assert.equal(deposits.filter(d => d.allocate === 'advance').length, land ? 1 : 5);
    if (land) assert.ok(members.some(m => m.userId === team.people.demoMember), 'the demo member login is one of the investors');
  }
});

test('every project has accounts, expenses, notices and events, and no reminder will be pushed', () => {
  const now = new Date('2026-12-24T12:00:00Z');
  for (const spec of PROJECTS) {
    const { rows } = buildProject(spec, 'tenant', 'project', team, now).ctx, events = rows.list('projectEvent');
    assert.ok(rows.list('account').some(a => a.type === 'bank' && a.balance > 0) && rows.list('account').some(a => a.type === 'cash' && a.balance > 0), spec.type);
    assert.ok(rows.list('expense').length >= 15 && rows.list('expense').some(e => e.status === 'pending'), spec.type);
    assert.ok(rows.list('projectNotice').length >= 2 && events.some(e => e.startsAt > now) && events.some(e => e.startsAt < now), spec.type);
    assert.ok(events.every(e => e.reminderOneHourSentAt && e.reminderTenMinSentAt)); assert.ok(rows.list('poll').every(p => +p.lastReminderAt >= +p.expiresAt));
    for (const t of rows.list('transfer')) assert.equal(rows.list('accountTransaction').filter(m => m.referenceId === t.id).length, 2);
  }
});

test('arguments are checked and amounts are written in taka words', () => {
  assert.throws(() => parseArgs([]), /two email addresses/);
  assert.throws(() => parseArgs(['--owner-email=a@b.co', '--member-email=A@b.co']), /different/);
  assert.throws(() => parseArgs(['--owner-email=a@b.co', '--member-email=c@b.co', '--aply']), /Unknown option/);
  assert.equal(parseArgs(['--owner-email=a@b.co', '--member-email=c@b.co']).apply, false);
  assert.equal(parseArgs(['--owner-email=a@b.co', '--member-email=c@b.co']).investorEmail, undefined);
  assert.equal(parseArgs(['--owner-email=a@b.co', '--member-email=c@b.co', '--investor-email=Inv@b.co']).investorEmail, 'inv@b.co');
  assert.throws(() => parseArgs(['--owner-email=a@b.co', '--member-email=c@b.co', '--investor-email=C@b.co']), /email address of its own/);
  assert.throws(() => parseArgs(['--owner-email=a@b.co', '--member-email=c@b.co', '--investor-email=nope']), /investor email is not a valid/);
  assert.equal(takaInWords(12_75_450), 'Twelve Lakh Seventy Five Thousand Four Hundred Fifty');
});

test('apply writes once, a rerun changes nothing and other organizations are untouched', { skip: !url }, async () => {
  const { prisma } = await import('../dist/core/prisma/client.js');
  try {
    const other = await prisma.tenant.create({ data: { name: 'Real customer', slug: `real-${Date.now()}` } }), options = parseArgs(['--owner-email=owner@example.com', '--member-email=member@example.com', '--apply']);
    await run({ ...options, apply: false }, () => {}); assert.equal(await prisma.tenant.count({ where: { slug: 'fund-nesta-presentation' } }), 0);
    await run(options, () => {});
    const counts = () => Promise.all(['tenant', 'user', 'project', 'member', 'deposit', 'accountTransaction', 'upload', 'activity'].map(m => prisma[m].count())), before = await counts();
    await run(options, () => {}); assert.deepEqual(await counts(), before);
    assert.equal(await prisma.project.count({ where: { tenantId: other.id } }), 0);
    assert.equal(await prisma.notification.count(), 0); assert.equal(await prisma.billingMessage.count(), 0);
    await assert.rejects(run({ ...options, ownerEmail: 'someone@example.com' }, () => {}), /other login emails/);
    // The investor login can be added to the organization later; it opens the land project only, as one investor.
    const withInvestor = { ...options, investorEmail: 'investor@example.com' };
    await run(withInvestor, () => {});
    const login = await prisma.user.findUnique({ where: { email: 'investor@example.com' } }), account = await prisma.tenantUser.findFirst({ where: { userId: login.id } });
    const memberships = await prisma.projectMembership.findMany({ where: { userId: account.id }, include: { project: true, member: true } });
    assert.deepEqual(memberships.map(m => [m.project.projectType, m.role, m.member?.name]), [['land_development', 'member', 'Farzana Haque']]);
    const afterInvestor = await counts();
    await run(withInvestor, () => {}); assert.deepEqual(await counts(), afterInvestor);
    await run(options, () => {}); assert.deepEqual(await counts(), afterInvestor, 'leaving the option out later changes nothing');
    await assert.rejects(run({ ...options, investorEmail: 'other@example.com' }, () => {}), /already signs in as investor@example.com/);
  } finally { await prisma.$disconnect(); }
});

test('--reset needs --only and empties only the demo projects it filled, then fills them again', { skip: !url }, async () => {
  assert.throws(() => parseArgs(['--owner-email=a@b.co', '--member-email=c@b.co', '--reset']), /name them with --only/);
  assert.equal(parseArgs(['--owner-email=a@b.co', '--member-email=c@b.co', '--only=land_development', '--reset']).reset, true);
  const { prisma } = await import('../dist/core/prisma/client.js');
  try {
    const options = parseArgs(['--owner-email=owner@example.com', '--member-email=member@example.com', '--investor-email=investor@example.com', '--apply']);
    await run(options, () => {});
    const tenant = await prisma.tenant.findUnique({ where: { slug: 'fund-nesta-presentation' } });
    const byType = async type => prisma.project.findFirst({ where: { tenantId: tenant.id, projectType: type, isActive: true, name: { not: 'Meghna Green Shareholders' } } });
    const oldLand = await byType('land_development'), fund = await byType('fund_shares');
    const oldShare = await prisma.project.findFirst({ where: { tenantId: tenant.id, name: 'Meghna Green Shareholders' } });
    const fundCounts = () => Promise.all(['member', 'deposit', 'upload', 'activity'].map(m => prisma[m].count({ where: { projectId: fund.id } })));
    const fundBefore = await fundCounts(), oldKeys = (await prisma.upload.findMany({ where: { projectId: oldLand.id }, select: { storageKey: true } })).map(u => u.storageKey);
    // A land project someone added to the demo organization by hand is never touched.
    const handMade = await prisma.project.create({ data: { tenantId: tenant.id, name: 'Hand made land', projectType: 'land_development', totalShares: 1 } });
    const lines = [];
    await run({ ...options, apply: false, only: ['land_development'], reset: true }, line => lines.push(line));
    assert.ok(lines.some(line => /Will reset Meghna Green Land and Meghna Green Shareholders/.test(line)), lines.join('\n'));
    assert.ok(await prisma.project.findUnique({ where: { id: oldLand.id } }), 'a dry run changes nothing');
    await run({ ...options, only: ['land_development'], reset: true }, () => {});
    assert.equal(await prisma.project.findUnique({ where: { id: oldLand.id } }), null);
    assert.equal(await prisma.project.findUnique({ where: { id: oldShare.id } }), null);
    assert.ok(await prisma.project.findUnique({ where: { id: handMade.id } }));
    const land = await prisma.project.findFirst({ where: { tenantId: tenant.id, projectType: 'land_development', isActive: true, id: { not: handMade.id } } });
    const { existsSync } = await import('node:fs'), { resolve } = await import('node:path');
    const root = resolve(process.cwd(), process.env.UPLOAD_LOCAL_DIR ?? 'storage/uploads');
    assert.ok(oldKeys.length && oldKeys.every(key => !existsSync(resolve(root, key))), 'the old files are gone');
    assert.ok((await prisma.upload.findMany({ where: { projectId: land.id }, select: { storageKey: true } })).every(u => existsSync(resolve(root, u.storageKey))), 'the new files are stored');
    const share = await prisma.project.findFirst({ where: { tenantId: tenant.id, name: 'Meghna Green Shareholders', isActive: true } });
    assert.ok(land && share && land.id !== oldLand.id);
    assert.equal(land.landSettings.share_project_id, share.id);
    assert.equal(await prisma.member.count({ where: { projectId: land.id } }), 6);
    assert.ok(await prisma.member.count({ where: { projectId: share.id } }) >= 12);
    const investor = await prisma.member.findFirst({ where: { projectId: land.id, name: 'Farzana Haque' } });
    assert.ok(investor.userId, 'the investor login is linked again');
    assert.deepEqual(await fundCounts(), fundBefore, 'other demo projects are untouched');
    // A second reset works from the new projects.
    await run({ ...options, only: ['land_development'], reset: true }, () => {});
    assert.equal(await prisma.project.count({ where: { tenantId: tenant.id, name: 'Meghna Green Shareholders' } }), 1);
  } finally { await prisma.$disconnect(); }
});

test('the land demo covers the whole journey: investors, costs, categories, buyers in the share project and a profit round', () => {
  const spec = PROJECTS.find(p => p.type === 'land_development');
  const { ctx, project } = buildProject(spec, 'tenant', 'land', team, new Date('2026-12-24T12:00:00Z'), { shareProjectId: 'share' });
  const rows = ctx.rows, investors = rows.list('member').filter(m => m.projectId === 'land'), buyers = rows.list('member').filter(m => m.projectId === 'share');
  // Far fewer investors than shareholders, as in a real land project.
  assert.equal(investors.length, 6);
  assert.ok(buyers.length >= 2 * investors.length, `${buyers.length} shareholders for ${investors.length} investors`);
  assert.equal(project.totalShares, investors.reduce((n, m) => n + m.shares, 0), 'the land project counts stake parts, not buyers\' shares');
  // Investors pay investment calls; shareholders pay a down payment and installments, so the two never share a name.
  assert.ok(rows.list('schedule').every(s => s.name.startsWith('Investment call ')));
  assert.ok(rows.list('landSaleInstallment').every(i => /^(Down payment|Installment \d+|Full price)$/.test(i.label)), 'buyers keep payment-plan names');
  const taken = rows.list('landShareSale').filter(s => (s.status ?? 'active') === 'active');
  assert.equal(buyers.length, taken.length);
  assert.ok(taken.every(sale => buyers.some(b => b.id === sale.fundMemberId && b.shares === sale.shares)));
  // One investor took a share free; another investor's request for one waits for the owner.
  assert.deepEqual(rows.list('landShareSale').filter(s => s.investorMemberId).map(s => [s.status, s.totalAmount]).sort(), [['active', 0], ['requested', 0]]);
  assert.ok(rows.list('landShareCategory').some(c => c.priceSteps.length), 'a category has dated price rises');
  assert.equal(project.landSettings.share_project_id, 'share');
  assert.equal(rows.list('landShareCategory').length, 4);
  const payouts = rows.list('landProfitPayout'), round = rows.list('landProfitDistribution')[0];
  assert.equal(payouts.length, investors.length);
  assert.equal(payouts.reduce((n, p) => n + p.amount, 0), round.totalAmount);
  assert.ok(payouts.every(p => rows.list('accountTransaction').some(t => t.id === p.transactionId && t.direction === 'money_out' && t.amount === p.amount)));
  const landPaid = rows.list('landLink').filter(l => l.purpose === 'land_price').reduce((n, l) => n + rows.list('expense').find(e => e.id === l.entryId).amount, 0);
  assert.equal(rows.list('expense').filter(e => e.status === 'pending' && e.createdById === team.people.demoMember).length, 1, 'the member login posted one expense waiting for approval');
  // Units: the shop floor's lottery gave every shop share a unit and one paid-up shop was handed over.
  const units = rows.list('landUnit'), draw = rows.list('landAllocationDraw')[0], shopSales = rows.list('landShareSale').filter(s => s.categoryId === draw.categoryId);
  assert.equal(units.length, 20);
  assert.equal(draw.results.length, shopSales.reduce((n, s) => n + s.shares, 0));
  assert.ok(shopSales.every(s => units.filter(u => u.saleId === s.id).length === s.shares));
  assert.equal(units.filter(u => u.handedOverOn).length, 1);
  // Transfers: one share moved between investors with a fee to the project; one request to sell is waiting.
  const transfers = rows.list('landStakeTransfer'), done = transfers.find(t => t.status === 'completed');
  assert.deepEqual(transfers.map(t => t.status ?? 'requested').sort(), ['completed', 'requested']);
  assert.ok(rows.list('accountTransaction').some(t => t.id === done.feeTransactionId && t.direction === 'money_in' && t.amount === done.feeAmount));
  assert.equal(rows.list('landShareSale').filter(s => s.buyerInvitedAt).length, 2);
  assert.equal(landPaid, project.landSettings.agreed_price, 'the land is fully paid before profit is shared');
});

test('the investor login is a land investor of its own and posts the expense waiting for approval', async () => {
  const { LAND_DEMO_INVESTORS, LAND_DEMO_INVESTOR_LOGIN } = await import('../dist/scripts/presentation-demo/funded-projects.js');
  assert.ok(LAND_DEMO_INVESTORS.includes(LAND_DEMO_INVESTOR_LOGIN)); assert.notEqual(LAND_DEMO_INVESTOR_LOGIN, 0);
  const withInvestor = { ...team, people: { ...team.people, demoInvestor: 'i' } };
  const { ctx } = buildProject(PROJECTS.find(p => p.type === 'land_development'), 'tenant', 'land', withInvestor, new Date('2026-12-24T12:00:00Z'), { shareProjectId: 'share' });
  const posted = ctx.rows.list('expense').filter(e => e.createdById === 'i');
  assert.deepEqual(posted.map(e => [e.title, e.status]), [['Site guard for December', 'pending']]);
  assert.ok(ctx.rows.list('landLink').some(l => l.entryId === posted[0].id && l.createdById === 'i'));
});
