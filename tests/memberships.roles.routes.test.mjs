import { fixtureTransactionClient, installAccountReadFixtures, installAccountRelationFixtures, installSubscriptionReadFixtures } from './helpers/normalized-fixtures.mjs';
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import express from 'express';
import { prisma } from '../dist/core/prisma/client.js';
import { authenticate } from '../dist/core/security/auth.middleware.js';
import { signAccessToken } from '../dist/core/security/jwt.js';
import { membershipsRouter } from '../dist/modules/memberships/memberships.routes.js';

let server;
let url;
let members;
let memberships;
let transactionCalls;

const user = {
  id: 'target-user',
  tenantId: 'tenant',
  name: 'Access Only User',
  mobile: 'e:target-user',
  email: null,
  isActive: true
};

function matchesMembership(where, membership) {
  return (!where.id || where.id === membership.id)
    && (!where.projectId || where.projectId === membership.projectId)
    && (!where.userId || where.userId === membership.userId)
    && (!where.role || where.role === membership.role);
}

before(() => {
  // Authentication records activity when a fixture has no lastActiveAt timestamp.
  prisma.user.updateMany = async () => ({ count: 1 });
  prisma.tenant.findUniqueOrThrow = async () => ({ contact: { subscription: { package: "free" } } });
  prisma.project.findFirstOrThrow = async () => ({ id: 'project', tenantId: 'tenant', name: 'Fund Nesta' });
  prisma.user.findMany = async () => [user];
  prisma.user.findFirstOrThrow = async () => user;
  prisma.projectMembership.findFirst = async ({ where }) => memberships.find((row) => matchesMembership(where, row)) ?? null;
  prisma.projectMembership.findFirstOrThrow = async ({ where }) => {
    const row = memberships.find((item) => matchesMembership(where, item));
    if (!row) throw new Error('Membership not found');
    return row;
  };
  prisma.projectMembership.create = async ({ data }) => {
    const row = { id: `membership-${memberships.length + 1}`, isActive: true, ...data };
    memberships.push(row);
    return row;
  };
  prisma.projectMembership.upsert = async ({ where, update, create }) => {
    const key = where.projectId_userId_role;
    const existing = memberships.find((row) => row.projectId === key.projectId && row.userId === key.userId && row.role === key.role);
    if (existing) return Object.assign(existing, update);
    const row = { id: `membership-${memberships.length + 1}`, isActive: true, ...create };
    memberships.push(row);
    return row;
  };
  prisma.projectMembership.updateMany = async ({ where, data }) => {
    const rows = memberships.filter((row) => row.tenantId === where.tenantId
      && row.projectId === where.projectId
      && row.userId === where.userId
      && row.memberId === where.memberId);
    rows.forEach((row) => Object.assign(row, data));
    return { count: rows.length };
  };
  prisma.member.findFirst = async ({ where }) => members.find((row) => (
    row.tenantId === where.tenantId
    && row.projectId === where.projectId
    && (!where.userId || row.userId === where.userId)
    && (!where.mobile || row.mobile === where.mobile)
  )) ?? null;
  prisma.member.update = async ({ where, data }) => {
    const row = members.find(item => item.id === where.id);
    assert.ok(row, 'only a saved member may be updated');
    return Object.assign(row, data);
  };
  prisma.member.create = async ({ data }) => {
    const row = { id: `member-${members.length + 1}`, ...data };
    members.push(row);
    return row;
  };
  prisma.$transaction = async (callback) => {
    transactionCalls += 1;
    return callback(fixtureTransactionClient(prisma));
  };
  prisma.activity.create = async ({ data }) => data;

  installSubscriptionReadFixtures(prisma);
installAccountRelationFixtures(prisma);
const app = express();
  installAccountReadFixtures(prisma);
app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = { tenantId: 'tenant', projectId: 'project', userId: req.header('x-actor') ?? 'owner', memberId: null, roles: (req.header('x-role') ?? 'owner').split(',') };
    next();
  });
  app.use('/v1/memberships', membershipsRouter);
  app.use((error, _req, res, _next) => res.status(error.statusCode ?? 500).json({ error: error.message }));
  server = app.listen(0, '127.0.0.1');
  return new Promise((resolve) => server.once('listening', () => {
    url = `http://127.0.0.1:${server.address().port}/v1/memberships`;
    resolve();
  }));
});

beforeEach(() => {
  members = [];
  memberships = [];
  transactionCalls = 0;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

async function assign(role) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user_id: user.id, role })
  });
  return { status: response.status, body: await response.json() };
}

for (const role of ['admin', 'accountant']) {
  test(`${role}-only assignment does not create a member`, async () => {
    const result = await assign(role);
    assert.equal(result.status, 201);
    assert.equal(result.body.data.member_id, null);
    assert.equal(members.length, 0);
    assert.deepEqual(memberships.map((row) => row.role), [role]);
    assert.equal(memberships[0].memberId, null);
  });
}

test('an explicit member assignment still creates and links the member record', async () => {
  const result = await assign('member');
  assert.equal(result.status, 201);
  assert.equal(result.body.data.member_id, 'member-1');
  assert.equal(members.length, 1);
  assert.deepEqual(memberships.map((row) => row.role), ['member']);
  assert.equal(memberships[0].memberId, 'member-1');
});

test('sign-in does not promote an admin-only user to member', async () => {
  const token = signAccessToken({ sessionId: 'session', userId: user.id, tenantId: 'tenant' });
  prisma.session.findFirst = async () => ({
    id: 'session',
    tenantId: 'tenant',
    userId: user.id,
    activeProjectId: 'project',
    user
  });
  prisma.projectMembership.findMany = async () => [{
    id: 'admin-membership',
    tenantId: 'tenant',
    projectId: 'project',
    userId: user.id,
    memberId: null,
    role: 'admin',
    isActive: true
  }];

  const req = {
    header(name) {
      if (name.toLowerCase() === 'authorization') return `Bearer ${token}`;
      return undefined;
    }
  };
  let nextError;
  installAccountRelationFixtures(prisma);
  await authenticate(req, {}, (error) => { nextError = error; });

  assert.equal(nextError, undefined);
  assert.equal(req.auth.memberId, null);
  assert.equal(req.auth.roles.includes('member'), false);
  assert.equal(transactionCalls, 0);
  assert.equal(members.length, 0);
});

test('custom role assignment stores its scoped definition without granting an independent auditor or creating a member', async () => {
  prisma.projectRole.updateMany = async ({where}) => ({count:where.id==='custom-project'&&where.projectId==='project'&&where.tenantId==='tenant'?1:0});
  const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({user_id:user.id,role:'auditor',custom_role_id:'custom-project'})});
  assert.equal(response.status,201); const result=await response.json(); assert.equal(result.data.custom_role_id,'custom-project');
  assert.equal(memberships[0].customRoleId,'custom-project'); assert.equal(members.length,0);
});
test('a foreign-project custom role cannot be assigned or create any membership', async () => {
  prisma.projectRole.updateMany = async () => ({count:0});
  const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({user_id:user.id,role:'auditor',custom_role_id:'foreign'})});
  assert.equal(response.status,404); assert.equal(memberships.length,0); assert.equal(members.length,0);
});
test('custom role assignment cannot smuggle an owner or admin storage role', async () => {
  for(const role of ['owner','admin']){
    const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({user_id:user.id,role,custom_role_id:'custom-project'})});
    assert.equal(response.status,400); assert.equal(memberships.length,0);
  }
});


test('granting an existing member accountant access does not enroll the acting owner', async () => {
  members.push({ id: 'existing-member', tenantId: 'tenant', projectId: 'project', userId: user.id,
    name: user.name, mobile: user.mobile, shares: 4, status: 'active' });
  memberships.push(
    { id: 'owner-role', tenantId: 'tenant', projectId: 'project', userId: 'owner', role: 'owner', memberId: null, isActive: true },
    { id: 'member-role', tenantId: 'tenant', projectId: 'project', userId: user.id, role: 'member', memberId: 'existing-member', isActive: true }
  );
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user_id: user.id, role: 'accountant', also_member: true }) });
  assert.equal(response.status, 201);
  assert.equal(members.length, 1);
  assert.equal(members[0].id, 'existing-member');
  assert.equal(members[0].shares, 4);
  assert.equal(members[0].userId, user.id);
  assert.deepEqual(memberships.filter(row => row.userId === 'owner').map(row => ({ role: row.role, memberId: row.memberId })), [{ role: 'owner', memberId: null }]);
  assert.deepEqual(memberships.filter(row => row.userId === user.id).map(row => row.role).sort(), ['accountant', 'member']);
});

async function as(role, path, method, body) {
  const response = await fetch(url + path, { method, headers: { 'content-type': 'application/json', 'x-role': role, 'x-actor': `${role}-user` }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

test('only an owner can make someone an admin, and nobody is given ownership here', async () => {
  const byAdmin = await as('admin', '', 'POST', { user_id: user.id, role: 'admin' });
  assert.equal(byAdmin.status, 403); assert.match(byAdmin.body.error, /owner can add or remove admins/);
  assert.equal(memberships.length, 0);
  for (const actor of ['owner', 'admin']) {
    const owner = await as(actor, '', 'POST', { user_id: user.id, role: 'owner' });
    assert.equal(owner.status, 403, `${actor} cannot give ownership`); assert.equal(memberships.length, 0);
  }
  assert.equal((await as('admin', '', 'POST', { user_id: user.id, role: 'accountant' })).status, 201, 'admins still manage other roles');
  assert.equal((await as('owner', '', 'POST', { user_id: user.id, role: 'admin' })).status, 201);
});

test('an admin cannot remove, demote or restore another admin or an owner', async () => {
  memberships.push({ id: 'm-admin', tenantId: 'tenant', projectId: 'project', userId: 'someone', role: 'admin', isActive: true, customRoleId: null },
    { id: 'm-owner', tenantId: 'tenant', projectId: 'project', userId: 'founder', role: 'owner', isActive: true, customRoleId: null },
    { id: 'm-old-admin', tenantId: 'tenant', projectId: 'project', userId: 'former', role: 'admin', isActive: false, customRoleId: null });
  for (const [path, body] of [['/m-admin', { is_active: false }], ['/m-admin', { role: 'accountant' }], ['/m-owner', { is_active: false }], ['/m-owner', { role: 'admin' }], ['/m-old-admin', { is_active: true }]]) {
    const res = await as('admin', path, 'PATCH', body);
    assert.equal(res.status, 403, `${path} ${JSON.stringify(body)}`);
  }
  assert.equal((await as('owner', '/m-owner', 'PATCH', { role: 'admin' })).status, 403, "an owner's role is not changed here");
  assert.deepEqual(memberships.map(row => [row.id, row.role, row.isActive]), [['m-admin', 'admin', true], ['m-owner', 'owner', true], ['m-old-admin', 'admin', false]]);
});
