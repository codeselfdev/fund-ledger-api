import { installOtpGuardFixture } from './helpers/otp-guard-fixture.mjs';
import { fixtureTransactionClient, installNormalizedFixtures } from './helpers/normalized-fixtures.mjs';
import assert from 'node:assert/strict';
import { before, after, beforeEach, test } from 'node:test';
import express from 'express';
import bcrypt from 'bcryptjs';
import nodemailer from 'nodemailer';
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test';
process.env.JWT_SECRET = 'identity-link-isolated-test-secret';
const { prisma } = await import('../dist/core/prisma/client.js');
const { env } = await import('../dist/config/env.js');
const { authRouter } = await import('../dist/modules/auth/auth.routes.js');
const { projectsRouter } = await import('../dist/modules/projects/projects.routes.js');
const { signAccessToken, hashToken } = await import('../dist/core/security/jwt.js');
const { createOneMonthTrial } = await import('../dist/core/subscription/subscription.service.js');

const nativeFetch = globalThis.fetch, originalTransport = nodemailer.createTransport;
let clientId = 0, users, tenants, projects, memberships, sessions, otpRows, emails, smsBodies, audits, nextId, server, base;
const copy = value => structuredClone(value);
function matches(row, where = {}) {
  if (!row) return false;
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true;
    if (key === 'OR') return value.some(item => matches(row, item));
    if (key === 'project') return matches(projects.find(project => project.id === row.projectId), value);
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      if ('in' in value) return value.in.includes(row[key]);
      if ('gt' in value) return row[key] > value.gt;
      return matches(row[key], value);
    }
    return row[key] === value;
  });
}
function reset() {
  nextId = 0; sessions = []; otpRows = []; emails = []; smsBodies = []; audits = [];
  tenants = [['knowledgium', 'Knowledgium School'], ['shuvra', 'Shuvra Chaya'], ['stranger-org', 'Unrelated Org']]
    .map(([id, name]) => ({ id, slug: id, name, subscription: createOneMonthTrial(), contact: {}, updatedAt: new Date(1) }));
  users = [
    { id: 'ri', tenantId: 'knowledgium', identityRootId: null, name: 'Raonak Islam', mobile: '+8801711000001', email: 'ri@example.test', isActive: true, deviceId: null },
    { id: 'rn', tenantId: 'shuvra', identityRootId: null, name: 'Raonak Niloy', mobile: '+8801811000002', email: 'rn@example.test', isActive: true, deviceId: null },
    { id: 'stranger', tenantId: 'stranger-org', identityRootId: null, name: 'Stranger', mobile: '+8801911000003', email: 'stranger@example.test', isActive: true, deviceId: null },
  ];
  projects = [['karigar', 'knowledgium', 'Karigar Mak Tower', 'billing'], ['shuvra-fund', 'shuvra', 'Shuvra Chaya', 'fund_shares'], ['unrelated', 'stranger-org', 'Unrelated Books', 'accounting']]
    .map(([id, tenantId, name, projectType]) => ({ id, tenantId, name, projectType, totalShares: 10, portalSettings: null, logoFileId: null, isActive: true }));
  memberships = [['ri', 'karigar', 'knowledgium'], ['rn', 'shuvra-fund', 'shuvra'], ['stranger', 'unrelated', 'stranger-org']]
    .map(([userId, projectId, tenantId]) => ({ id: `role-${userId}`, tenantId, projectId, userId, role: 'owner', memberId: null, isActive: true }));
}
function tokenFor(userId, projectId) {
  const user = users.find(row => row.id === userId), id = `session-${++nextId}`;
  const token = signAccessToken({ sessionId: id, userId, tenantId: user.tenantId });
  sessions.push({ id, userId, tenantId: user.tenantId, activeProjectId: projectId, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 60000), revokedAt: null });
  return token;
}
before(async () => {
  env.smtp.user = 'isolated-test'; env.smtp.pass = 'isolated-test';
  nodemailer.createTransport = () => ({ sendMail: async message => { emails.push(message); } });
  Object.assign(process.env, { BULKSMSBD_API_KEY: 'test-bulksms-key', BULKSMSBD_SENDER_ID: '8809617644688', BULKSMSBD_API_URL: 'https://bulksmsbd.test/api/smsapi' });
  globalThis.fetch = async (input, options) => {
    if (String(input) === 'https://bulksmsbd.test/api/smsapi') { smsBodies.push(Object.fromEntries(new URLSearchParams(String(options.body)))); return Response.json({ response_code: 202 }); }
    return nativeFetch(input, options);
  };
  prisma.$transaction = async fn => fn(fixtureTransactionClient(prisma));
  prisma.$queryRaw = async strings => strings.join('').includes('sms_daily_usage') ? [{ count: 1 }] : [];
  installOtpGuardFixture(prisma);
  prisma.tenant.findUnique = async ({ where }) => copy(tenants.find(row => matches(row, where)) ?? null);
  prisma.projectMembership.findMany = async ({ where }) => memberships.filter(row => matches(row, where)).map(row => {
    const project = projects.find(p => p.id === row.projectId);
    return copy({ ...row, project: { ...project, tenant: { name: tenants.find(t => t.id === project.tenantId).name } }, member: null, customRole: null });
  });
  prisma.projectMembership.findFirst = async ({ where }) => copy(memberships.find(row => matches(row, where)) ?? null);
  prisma.onboardingProgress.findUnique = async () => null;
  prisma.member.findFirst = async () => null;
  prisma.otpCode.create = async ({ data }) => { const row = { id: `otp-${++nextId}`, createdAt: new Date(), consumedAt: null, ...data }; otpRows.push(row); return row; };
  prisma.otpCode.updateMany = async ({ where, data }) => { const rows = otpRows.filter(row => matches(row, where)); rows.forEach(row => Object.assign(row, data)); return { count: rows.length }; };
  prisma.otpCode.findFirst = async ({ where }) => otpRows.filter(row => matches(row, where)).at(-1) ?? null;
  prisma.session.findFirst = async ({ where }) => { const row = sessions.find(row => matches(row, where)); return row ? copy({ ...row, user: { ...users.find(user => user.id === row.userId), lastActiveAt: new Date() } }) : null; };
  prisma.session.create = async ({ data }) => { const row = { id: `session-${++nextId}`, revokedAt: null, ...data }; sessions.push(row); return copy(row); };
  prisma.session.update = async ({ where, data }) => { const row = sessions.find(row => matches(row, where)); Object.assign(row, data); return copy(row); };
  prisma.activity.create = async ({ data }) => { audits.push(data); return data; };
  installNormalizedFixtures(prisma, { users: () => users, tenants: () => tenants, memberships: () => memberships, projects: () => projects,
    createAccount: async data => { const row = { id: `account-${++nextId}`, isActive: true, identityRootId: null, ...data }; users.push(row); return row; },
    updateAccount: async (where, data) => { const row = users.find(row => row.id === where.id); Object.assign(row, data); return row; } });
  prisma.user.updateMany = async ({ where, data }) => { const rows = users.filter(row => !row.identityRootId && matches(row, where)); rows.forEach(row => Object.assign(row, data)); return { count: rows.length }; };
  const app = express(); app.set('trust proxy', 1); app.use(express.json()); app.use('/auth', authRouter); app.use('/projects', projectsRouter);
  app.use((error, _req, res, _next) => res.status(error.statusCode ?? 500).json({ error: error.message, code: error.code }));
  server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => { reset(); clientId++; });
after(async () => { globalThis.fetch = nativeFetch; nodemailer.createTransport = originalTransport; await new Promise(resolve => server.close(resolve)); await prisma.$disconnect(); });
async function request(path, { token, body, projectId } = {}) {
  const res = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `192.0.2.${clientId}`, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(projectId ? { 'x-project-id': projectId } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: await res.json() };
}
const projectNames = async (userId, projectId) => (await request('/projects', { token: tokenFor(userId, projectId), projectId })).body.data.map(row => `${row.tenant_name}: ${row.name}`).sort();
const emailCode = () => emails.at(-1).text.match(/\b\d{6}\b/)[0];

test('before linking, each login lists only its own organization', async () => {
  assert.deepEqual(await projectNames('ri', 'karigar'), ['Knowledgium School: Karigar Mak Tower']);
  assert.deepEqual(await projectNames('rn', 'shuvra-fund'), ['Shuvra Chaya: Shuvra Chaya']);
});

test('a code sent to the other login links both organizations, never a stranger, and switching works both ways', async () => {
  const token = tokenFor('ri', 'karigar');
  const sent = await request('/auth/link/request', { token, projectId: 'karigar', body: { email: 'rn@example.test' } });
  assert.equal(sent.status, 200); assert.deepEqual(sent.body.data, { sent: true, delivery: 'email', destination: 'r***@example.test' });
  assert.equal(emails.at(-1).to, 'rn@example.test'); assert.equal(otpRows.at(-1).mobile, 'link:email:rn@example.test');
  assert.equal((await request('/auth/link/confirm', { token, projectId: 'karigar', body: { email: 'rn@example.test', otp: '000000' } })).status, 401);
  const linked = await request('/auth/link/confirm', { token, projectId: 'karigar', body: { email: 'rn@example.test', otp: emailCode() } });
  assert.equal(linked.status, 200); assert.deepEqual(linked.body.data, { linked: true, identity_root_id: 'ri', organizations: 2 });
  assert.equal(users.find(row => row.id === 'rn').linkedToId, 'ri'); assert.equal(audits.at(-1).action, 'auth.identity_linked');
  const both = ['Knowledgium School: Karigar Mak Tower', 'Shuvra Chaya: Shuvra Chaya'];
  assert.deepEqual(await projectNames('ri', 'karigar'), both);
  assert.deepEqual(await projectNames('rn', 'shuvra-fund'), both);
  assert.deepEqual(await projectNames('stranger', 'unrelated'), ['Unrelated Org: Unrelated Books']);
  const switched = await request('/auth/switch-project', { token, projectId: 'karigar', body: { project_id: 'shuvra-fund' } });
  assert.equal(switched.status, 200); assert.equal(switched.body.data.user.id, 'rn'); assert.equal(switched.body.data.identity_root_id, 'ri'); assert.ok(switched.body.data.token);
  const back = await request('/auth/switch-project', { token: switched.body.data.token, projectId: 'shuvra-fund', body: { project_id: 'karigar' } });
  assert.equal(back.status, 200); assert.equal(back.body.data.user.id, 'ri'); assert.equal(back.body.data.identity_root_id, 'ri');
  assert.equal((await request('/auth/switch-project', { token, projectId: 'karigar', body: { project_id: 'unrelated' } })).status, 403);
});

test('a Bangladeshi mobile gets the link code by BulkSMSBD, and that code cannot sign anyone in', async () => {
  const token = tokenFor('ri', 'karigar');
  const sent = await request('/auth/link/request', { token, projectId: 'karigar', body: { mobile: '+8801811000002' } });
  assert.equal(sent.status, 200); assert.equal(sent.body.data.delivery, 'sms'); assert.equal(sent.body.data.destination, '+880181****02');
  assert.equal(smsBodies[0].number, '8801811000002'); const code = smsBodies[0].message.match(/^Your Fund Nesta OTP is (\d{6})$/)[1];
  assert.equal(otpRows.at(-1).mobile, 'link:sms:+8801811000002');
  assert.equal((await request('/auth/login', { body: { mobile: '+8801811000002', otp: code } })).status, 401);
  // The failed sign-in attempt does not use up the link code.
  assert.equal((await request('/auth/link/confirm', { token, projectId: 'karigar', body: { mobile: '+8801811000002', otp: code } })).status, 200);
});

test('a link code is single use and stays valid only for linking', async () => {
  const token = tokenFor('ri', 'karigar');
  await request('/auth/link/request', { token, projectId: 'karigar', body: { mobile: '+8801811000002' } });
  const code = smsBodies.at(-1).message.match(/(\d{6})$/)[1];
  assert.equal((await request('/auth/link/confirm', { token, projectId: 'karigar', body: { mobile: '+8801811000002', otp: code } })).status, 200);
  assert.equal((await request('/auth/link/confirm', { token, projectId: 'karigar', body: { mobile: '+8801811000002', otp: code } })).status, 401);
});

test('linking refuses unknown contacts, your own login, non-Bangladeshi SMS and two accounts in one organization', async () => {
  const token = tokenFor('ri', 'karigar'), link = body => request('/auth/link/request', { token, projectId: 'karigar', body });
  const unknown = await link({ mobile: '+8801711999999' }); assert.equal(unknown.status, 404); assert.equal(smsBodies.length, 0);
  assert.equal((await link({ email: 'ri@example.test' })).status, 409);
  users.push({ id: 'abroad', tenantId: 'shuvra', identityRootId: null, name: 'Abroad', mobile: '+14155550100', email: 'abroad@example.test', isActive: true, deviceId: null });
  assert.equal((await link({ mobile: '+14155550100' })).status, 400);
  users.push({ id: 'ri-in-shuvra', tenantId: 'knowledgium', identityRootId: null, name: 'Duplicate', mobile: '+8801611000004', email: 'dup@example.test', isActive: true, deviceId: null });
  await link({ email: 'dup@example.test' });
  const shared = await request('/auth/link/confirm', { token, projectId: 'karigar', body: { email: 'dup@example.test', otp: emailCode() } });
  assert.equal(shared.status, 409); assert.match(shared.body.error, /Knowledgium School/); assert.equal(users.find(row => row.id === 'ri-in-shuvra').linkedToId, undefined);
});
