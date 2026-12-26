import assert from 'node:assert/strict';
import { test } from 'node:test';
const contact = await import('../dist/modules/members/member-contact.js');

test('saved guardians are cleaned and a member without a mobile is reached through one', () => {
  assert.deepEqual(contact.memberGuardians([{ name: 'Md. Harun', relation: '', mobile: '' }, { name: 'X' }, 'junk', { name: 'Tanjjr', relation: 'Son', mobile: '01728576780' }]),
    [{ name: 'Md. Harun', relation: null, mobile: null }, { name: 'Tanjjr', relation: 'Son', mobile: '01728576780' }]);
  assert.deepEqual(contact.memberGuardians(null), []);
  assert.equal(contact.memberGuardiansSchema.safeParse(Array.from({ length: 4 }, () => ({ name: 'Guardian' }))).success, false, 'at most three');
  assert.equal(contact.memberContact({ mobile: '+8801711000001', guardians: [] }).mobile, '+8801711000001');
  const reached = contact.memberContact({ mobile: null, guardians: [{ name: 'No Phone' }, { name: 'Md. Harun', mobile: '+8801682747990' }] });
  assert.equal(reached.mobile, '+8801682747990'); assert.equal(reached.via.name, 'Md. Harun');
  assert.equal(contact.optionalMemberMobile.parse('   '), null);
  assert.equal(contact.optionalMemberMobile.parse(undefined), undefined);
});
