import assert from 'node:assert/strict';
import { test, before, after, beforeEach } from 'node:test';
import express from 'express';
Object.assign(process.env, { DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/test', JWT_SECRET: 'land-investor-isolated-tests' });
const { prisma } = await import('../dist/core/prisma/client.js');
const investor = await import('../dist/modules/land/land-investor.js');
const invitations = await import('../dist/core/invitations/project-invitation.service.js');
const settings = await import('../dist/core/projects/project-settings.js');
const { expensesRouter } = await import('../dist/modules/expenses/expenses.routes.js');
const { landRouter } = await import('../dist/modules/land/land.routes.js');
const { errorHandler } = await import('../dist/core/http/error-handler.js');

let db, server, base;
beforeEach(() => {
  db = {
    projectType: 'land_development',
    memberships: [{ userId: 'investor', role: 'member' }, { userId: 'clerk', role: 'cashier' }, { userId: 'both', role: 'member' }, { userId: 'both', role: 'accountant' }],
    expenses: [
      { id: 'by-investor', tenantId: 'tenant', projectId: 'project', createdById: 'investor', status: 'pending', amount: 500, accountId: 'cash', expenseDate: new Date(), createdAt: new Date() },
      { id: 'by-clerk', tenantId: 'tenant', projectId: 'project', createdById: 'clerk', status: 'pending', amount: 500, accountId: 'cash', expenseDate: new Date(), createdAt: new Date() },
    ],
    uploads: [{ id: 'mine', userId: 'investor' }, { id: 'theirs', userId: 'clerk' }],
    links: [], documents: [],
  };
});
before(async () => {
  prisma.onboardingProgress.findUnique = async () => null;
  prisma.project.findFirst = async ({ where }) => (where.projectType && where.projectType !== db.projectType ? null : { id: 'project', projectType: db.projectType, portalSettings: null });
  prisma.project.findFirstOrThrow = async () => ({ id: 'project', projectType: db.projectType, portalSettings: null });
  prisma.projectMembership.findFirst = async () => ({ id: 'accountant-membership' });
  prisma.projectMembership.findMany = async ({ where }) => db.memberships.filter(row => !where.userId?.in || where.userId.in.includes(row.userId));
  prisma.expense.findFirst = async ({ where }) => db.expenses.find(row => row.id === where.id) ?? null;
  prisma.expense.findMany = async () => db.expenses;
  prisma.account.findFirst = async () => null; // stops an allowed approval right after the investor check
  const fits = (row, where) => Object.entries(where).every(([key, value]) => value === undefined || typeof value === 'object' || row[key] === value);
  prisma.expense.findFirst = async ({ where }) => db.expenses.find(row => fits(row, where)) ?? null;
  prisma.landStage.findFirst = async ({ where }) => (where.id === 'stage' ? { id: 'stage' } : null);
  prisma.landLink.findUnique = async () => null;
  prisma.landLink.create = async ({ data }) => { const row = { id: 'link-' + db.links.length, ...data }; db.links.push(row); return row; };
  prisma.upload.findFirst = async ({ where }) => db.uploads.find(row => row.id === where.id && (!where.userId || row.userId === where.userId)) ?? null;
  prisma.landDocument.create = async ({ data }) => { const row = { id: 'doc-' + db.documents.length, createdAt: new Date(), ...data }; db.documents.push(row); return row; };
  prisma.activity.create = async ({ data }) => data;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { tenantId: 'tenant', projectId: 'project', userId: req.header('x-user') ?? 'investor', roles: (req.header('x-role') ?? 'member').split(',') }; next(); });
  app.use('/expenses', expensesRouter);
  app.use('/land', landRouter);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/expenses`;
});
after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await prisma.$disconnect(); });
const call = (path, role, init = {}) => fetch(base + path, { method: 'POST', ...init, headers: { 'content-type': 'application/json', 'x-role': role, 'x-user': 'reviewer', ...init.headers } }).then(async res => ({ status: res.status, body: await res.json() }));

test('in a land project anyone who is only a member is an investor; a team role makes them team', () => {
  assert.equal(investor.isLandInvestorOnly(['member']), true);
  assert.equal(investor.isLandInvestorOnly(['member', 'accountant']), false);
  assert.equal(investor.isLandInvestorOnly(['owner']), false);
  assert.equal(investor.isLandInvestorOnly(['cashier']), false);
  assert.equal(investor.canDecideInvestorExpense(['admin']), true);
  assert.equal(investor.canDecideInvestorExpense(['approver', 'accountant']), false);
});

test('only the owner or an admin approves or rejects what an investor posted', async () => {
  for (const role of ['approver', 'accountant']) {
    const approve = await call('/by-investor/approve', role);
    assert.equal(approve.status, 403);
    assert.match(JSON.stringify(approve.body), /owner or admin approves/);
  }
  const reject = await call('/by-investor/reject', 'approver', { body: JSON.stringify({ reason: 'Not a project cost' }) });
  assert.equal(reject.status, 403);
  assert.match(JSON.stringify(reject.body), /owner or admin approves/);
  const admin = await call('/by-investor/approve', 'admin');
  assert.doesNotMatch(JSON.stringify(admin.body), /owner or admin approves/);
});

test('what the team posts follows the usual review, and other projects are unchanged', async () => {
  const clerk = await call('/by-clerk/approve', 'approver');
  assert.doesNotMatch(JSON.stringify(clerk.body), /owner or admin approves/);
  db.projectType = 'fund_shares';
  const fund = await call('/by-investor/approve', 'approver');
  assert.doesNotMatch(JSON.stringify(fund.body), /owner or admin approves/);
});

test('investors post one-off expenses in land projects only', async () => {
  const repeat = await call('', 'member', { body: JSON.stringify({ title: 'Survey', amount: 500, category_def_id: 'survey', account_id: 'cash', expense_date: '2026-12-20', repeat: 'monthly', request_key: '1b671a64-40d5-491d-8315-c34d7d24e6e2' }) });
  assert.equal(repeat.status, 400);
  assert.match(JSON.stringify(repeat.body), /one-off expenses/);
  db.projectType = 'fund_shares';
  const fund = await call('', 'member', { body: JSON.stringify({ title: 'Survey', amount: 500, category_def_id: 'survey', account_id: 'cash', expense_date: '2026-12-20' }) });
  assert.equal(fund.status, 403);
});

test('the expense list marks what investors posted', async () => {
  const res = await fetch(base, { headers: { 'x-role': 'member' } }).then(r => r.json());
  const rows = res.data ?? res;
  assert.deepEqual(rows.map(row => [row.id, row.postedByInvestor]), [['by-investor', true], ['by-clerk', false]]);
});

test('a land project sends every deposit to the owner or an admin, even with an accountant on the team', async () => {
  assert.equal(await settings.projectDepositRoute('tenant', 'project'), 'admin');
  db.projectType = 'fund_shares';
  assert.equal(await settings.projectDepositRoute('tenant', 'project'), 'accountant');
});

test('a land project invites its members as investors and says what they can do', () => {
  const land = invitations.invitationWording('land_development', 'member');
  assert.equal(land.roleLabel, 'investor');
  assert.match(land.portalDescription, /stage by stage/);
  assert.deepEqual(invitations.invitationWording('fund_shares', 'member'), { roleLabel: 'member' });
  assert.deepEqual(invitations.invitationWording('land_development', 'accountant'), { roleLabel: 'accountant' });
  assert.match(invitations.buildProjectInvitationSummary({ inviteeName: 'Rumana', projectName: 'Meghna Green Land', role: 'member', roleLabel: 'investor' }), /as investor/);
});

const land = (path, init) => fetch(base.replace('/expenses', '/land') + path, { ...init, headers: { 'content-type': 'application/json', 'x-role': 'member', 'x-user': 'investor' } }).then(async res => ({ status: res.status, body: await res.json() }));

test('an investor tags the stage only on an expense they posted that still waits for approval', async () => {
  const theirs = await land('/links', { method: 'PUT', body: JSON.stringify({ entry_type: 'expense', entry_id: 'by-clerk', stage_id: 'stage' }) });
  assert.equal(theirs.status, 403);
  assert.match(JSON.stringify(theirs.body), /expense they posted/);
  const landPrice = await land('/links', { method: 'PUT', body: JSON.stringify({ entry_type: 'expense', entry_id: 'by-investor', stage_id: 'stage', purpose: 'land_price' }) });
  assert.equal(landPrice.status, 403);
  const own = await land('/links', { method: 'PUT', body: JSON.stringify({ entry_type: 'expense', entry_id: 'by-investor', stage_id: 'stage' }) });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.deepEqual(db.links.map(row => [row.entryId, row.stageId, row.purpose]), [['by-investor', 'stage', 'general']]);
  db.expenses[0].status = 'paid';
  const approved = await land('/links', { method: 'PUT', body: JSON.stringify({ entry_type: 'expense', entry_id: 'by-investor', stage_id: 'stage' }) });
  assert.equal(approved.status, 403);
});

test('an investor files documents they uploaded, not someone else’s upload', async () => {
  const theirs = await land('/documents', { method: 'POST', body: JSON.stringify({ file_id: 'theirs', title: 'Survey map', category: 'survey_map' }) });
  assert.equal(theirs.status, 404);
  const mine = await land('/documents', { method: 'POST', body: JSON.stringify({ file_id: 'mine', title: 'Survey map', category: 'survey_map' }) });
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  assert.equal(db.documents[0].uploadedById, 'investor');
});
