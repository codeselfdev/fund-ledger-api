import assert from 'node:assert/strict';
import { test } from 'node:test';
const { assertRoleGrantAllowed: check } = await import('../dist/modules/memberships/role-grant.policy.js');
const owner = ['owner'], admin = ['admin'];
const ok = (input) => assert.doesNotThrow(() => check(input));
const no = (input, pattern) => assert.throws(() => check(input), (e) => e.statusCode === 403 && pattern.test(e.message));

test('owners add, demote, remove and restore admins; admins cannot', () => {
  ok({ actorRoles: owner, nextRole: 'admin' });
  ok({ actorRoles: owner, currentRole: 'admin', currentActive: true, nextRole: 'accountant', nextActive: true });
  ok({ actorRoles: owner, currentRole: 'admin', currentActive: true, nextRole: 'admin', nextActive: false });
  ok({ actorRoles: owner, currentRole: 'admin', currentActive: false, nextRole: 'admin', nextActive: true });
  ok({ actorRoles: owner, currentRole: 'accountant', currentActive: true, nextRole: 'admin', nextActive: true });
  for (const input of [{ nextRole: 'admin' }, { currentRole: 'admin', currentActive: true, nextRole: 'auditor', nextActive: true }, { currentRole: 'admin', currentActive: true, nextRole: 'admin', nextActive: false },
    { currentRole: 'admin', currentActive: false, nextRole: 'admin', nextActive: true }, { currentRole: 'member', currentActive: true, nextRole: 'admin', nextActive: true }]) no({ actorRoles: admin, ...input }, /owner can add or remove admins/);
});

test('ownership is never given here; owners are protected', () => {
  no({ actorRoles: owner, nextRole: 'owner' }, /Ownership/);
  no({ actorRoles: owner, currentRole: 'admin', currentActive: true, nextRole: 'owner', nextActive: true }, /Ownership/);
  no({ actorRoles: owner, currentRole: 'owner', currentActive: true, nextRole: 'admin', nextActive: true }, /owner's role/);
  no({ actorRoles: admin, currentRole: 'owner', currentActive: true, nextRole: 'owner', nextActive: false }, /Only an owner/);
  no({ actorRoles: admin, currentRole: 'owner', currentActive: false, nextRole: 'owner', nextActive: true }, /Only an owner/);
  ok({ actorRoles: owner, currentRole: 'owner', currentActive: true, nextRole: 'owner', nextActive: false });
});

test('other roles, and linking a person as a member, stay with owners and admins', () => {
  for (const actorRoles of [owner, admin]) {
    ok({ actorRoles, nextRole: 'accountant' });
    ok({ actorRoles, currentRole: 'accountant', currentActive: true, nextRole: 'approver', nextActive: true });
    ok({ actorRoles, currentRole: 'cashier', currentActive: true, nextRole: 'cashier', nextActive: false });
    ok({ actorRoles, currentRole: 'owner', currentActive: true, nextRole: 'owner', nextActive: true });
    ok({ actorRoles, currentRole: 'admin', currentActive: true, nextRole: 'admin', nextActive: true });
  }
});
