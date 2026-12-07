import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prisma } from '../dist/core/prisma/client.js';
import { smsDay } from '../dist/modules/auth/otp-delivery.service.js';
import { assertOtpRequestAllowed, listOtpLocks, otpGuardContact, unlockOtpContact, verifyOtpAttempt, OtpAttemptError } from '../dist/modules/auth/otp-attempts.service.js';
import { installOtpGuardFixture } from './helpers/otp-guard-fixture.mjs';

const nativeQuery = prisma.$queryRaw, nativeExecute = prisma.$executeRaw, nativeUsers = prisma.user.findMany;
let rows, checks;
const contact = 'mobile:+8801913432359';
const yesterday = () => new Date(Date.parse(`${smsDay()}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
const wrong = () => { checks++; return Promise.resolve(false); };
const right = () => { checks++; return Promise.resolve(true); };
const attempt = (verify = wrong, key = contact) => verifyOtpAttempt(key, verify).then(() => ({ ok: true }), error => error);

beforeEach(() => {
  prisma.$queryRaw = async () => { throw new Error('unexpected SQL'); };
  prisma.$executeRaw = async () => { throw new Error('unexpected SQL'); };
  rows = installOtpGuardFixture(prisma); checks = 0;
  prisma.user.findMany = async () => [{ name: 'Raonak', mobile: '+8801913432359', email: null }];
});
after(async () => { prisma.$queryRaw = nativeQuery; prisma.$executeRaw = nativeExecute; prisma.user.findMany = nativeUsers; await prisma.$disconnect(); });

test('login contacts are normalized the way people type them', () => {
  for (const mobile of ['01913432359', '+880 1913-432359', '8801913432359', '+8801913432359']) assert.equal(otpGuardContact({ mobile }), contact, mobile);
  assert.equal(otpGuardContact({ email: ' Name@Example.COM ' }), 'email:name@example.com');
});

test('five wrong codes a day, with the attempts left in every answer', async () => {
  for (const left of [4, 3, 2, 1]) {
    const error = await attempt();
    assert.equal(error.statusCode, 401); assert.equal(error.code, OtpAttemptError.Invalid);
    assert.equal(error.fields.attempts_left_today, left); assert.equal(error.fields.attempts_left_before_lock, 10 - (5 - left));
    assert.equal(error.message, `Wrong code. ${left} ${left === 1 ? 'attempt' : 'attempts'} left today.`);
  }
  const fifth = await attempt();
  assert.equal(fifth.statusCode, 429); assert.equal(fifth.code, OtpAttemptError.DailyLimit); assert.match(fifth.message, /tomorrow/);
  const sixth = await attempt(right);
  assert.equal(sixth.code, OtpAttemptError.DailyLimit); assert.equal(checks, 5, 'a blocked attempt never checks the code, even a right one');
  await assert.rejects(assertOtpRequestAllowed(contact), error => error.code === OtpAttemptError.DailyLimit);
  assert.equal(rows.get(contact).locked_at, null);
});

test('ten wrong codes in a row lock the login across days until support unlocks it', async () => {
  for (let i = 0; i < 5; i++) await attempt();
  rows.get(contact).day = yesterday();
  await assertOtpRequestAllowed(contact);
  const first = await attempt();
  assert.equal(first.message, 'Wrong code. 4 more wrong codes will lock this login.');
  for (let i = 0; i < 2; i++) await attempt();
  assert.equal((await attempt()).message, 'Wrong code. One more wrong code will lock this login.');
  const tenth = await attempt();
  assert.equal(tenth.statusCode, 423); assert.equal(tenth.code, OtpAttemptError.Locked); assert.match(tenth.message, /Contact support/);
  assert.ok(rows.get(contact).locked_at instanceof Date);
  rows.get(contact).day = yesterday();
  assert.equal((await attempt(right)).code, OtpAttemptError.Locked, 'a new day does not unlock it, and a right code is not even checked');
  assert.equal(checks, 10);
  await assert.rejects(assertOtpRequestAllowed(contact), error => error.statusCode === 423);

  const { locks } = await listOtpLocks();
  assert.equal(locks.length, 1); assert.equal(locks[0].value, '+8801913432359'); assert.equal(locks[0].locked, true); assert.deepEqual(locks[0].people, ['Raonak']);
  assert.deepEqual(await unlockOtpContact(contact), { contact, unlocked: true });
  await assertOtpRequestAllowed(contact);
  assert.deepEqual(await attempt(right), { ok: true });
  assert.deepEqual(await unlockOtpContact(contact), { contact, unlocked: false });
});

test('a right code resets the in-a-row count and is not a wrong code', async () => {
  for (let i = 0; i < 3; i++) await attempt();
  assert.deepEqual(await attempt(right), { ok: true });
  assert.equal(rows.get(contact).consecutive_failures, 0); assert.equal(rows.get(contact).day_failures, 3);
  assert.equal((await attempt()).fields.attempts_left_today, 1);
});

test('our own errors do not count against the person', async () => {
  await attempt();
  const failure = await attempt(() => Promise.reject(new Error('database down')));
  assert.equal(failure.message, 'database down');
  assert.equal(rows.get(contact).day_failures, 1); assert.equal(rows.get(contact).consecutive_failures, 1);
});

test('parallel guesses cannot go past the daily limit', async () => {
  const results = await Promise.all(Array.from({ length: 12 }, () => attempt()));
  assert.equal(checks, 5);
  assert.equal(results.filter(error => error.code === OtpAttemptError.DailyLimit).length, 8);
  assert.equal(rows.get(contact).day_failures, 5);
});

test('emails and mobiles are counted separately', async () => {
  for (let i = 0; i < 5; i++) await attempt();
  assert.deepEqual(await attempt(right, 'email:name@example.com'), { ok: true });
});

test('the migration creates the guard table with non-negative counts', () => {
  const sql = readFileSync(new URL('../prisma/migrations/20261207200000_otp_login_guards/migration.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE "otp_login_guards"/); assert.match(sql, /PRIMARY KEY \("contact"\)/); assert.match(sql, />= 0/);
});
