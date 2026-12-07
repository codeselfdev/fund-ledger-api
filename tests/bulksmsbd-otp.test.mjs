import { fixtureTransactionClient, installAccountReadFixtures } from './helpers/normalized-fixtures.mjs';
import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { createHash } from 'node:crypto';
import nodemailer from 'nodemailer';
import { prisma } from '../dist/core/prisma/client.js';
import { env } from '../dist/config/env.js';
import { smsDay, requestLoginOtp, reserveSmsScopes } from '../dist/modules/auth/otp-delivery.service.js';
import { isBangladeshiMobile, otpSmsText } from '../dist/modules/auth/bulksmsbd.js';
import { smsOtpContact, verifyOtp } from '../dist/modules/auth/auth.service.js';

const nativeFetch = globalThis.fetch;
const originalTransport = nodemailer.createTransport;
const ENV_KEYS = ['FIREBASE_WEB_API_KEY', 'BULKSMSBD_API_KEY', 'BULKSMSBD_SENDER_ID', 'BULKSMSBD_API_URL', 'BULKSMSBD_DAILY_LIMIT', 'NODE_ENV'];
const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
let usage, posts, firebase, emails, otpRows, reply;
const user = { id: 'owner', tenantId: 'tenant-a', email: 'owner@example.test' };
const API = 'https://bulksmsbd.test/api/smsapi';

beforeEach(() => {
  Object.assign(process.env, { FIREBASE_WEB_API_KEY: 'test-firebase-key', BULKSMSBD_API_KEY: 'test-bulksms-key', BULKSMSBD_SENDER_ID: '8809617644688', BULKSMSBD_API_URL: API, NODE_ENV: 'production' });
  delete process.env.BULKSMSBD_DAILY_LIMIT;
  usage = new Map(); posts = []; firebase = []; emails = []; otpRows = []; reply = () => Response.json({ response_code: 202, message_id: 1, success_message: 'SMS Submitted Successfully', error_message: '' });
  env.smtp.user = 'test'; env.smtp.pass = 'test';
  nodemailer.createTransport = () => ({ sendMail: async message => { emails.push(message); } });
  prisma.$transaction = async fn => { const snapshot = new Map(usage); try { return await fn(fixtureTransactionClient(prisma)); } catch (error) { usage = snapshot; throw error; } };
  prisma.$queryRaw = async (strings, scope, day, limit) => {
    if (strings.join('').includes('pg_advisory_xact_lock')) return [];
    const key = scope + ':' + day, count = usage.get(key) ?? 0;
    if (count >= limit) return [];
    usage.set(key, count + 1); return [{ count: count + 1 }];
  };
  prisma.$executeRaw = async (strings, scope, day) => {
    assert.match(strings.join('?'), /count = count - 1/);
    const key = scope + ':' + day; if ((usage.get(key) ?? 0) > 0) usage.set(key, usage.get(key) - 1); return 1;
  };
  prisma.smsDailyUsage.findMany = async ({ where }) => where.scope.in.map(scope => ({ scope, count: usage.get(scope + ':' + where.day.toISOString().slice(0, 10)) ?? 0 }));
  prisma.otpCode.updateMany = async () => ({ count: 0 });
  prisma.otpCode.create = async ({ data }) => { otpRows.push(data); return data; };
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith('https://identitytoolkit.googleapis.com/')) { firebase.push(url); return Response.json({ sessionInfo: 'firebase-verification-id' }); }
    assert.equal(String(url), API);
    posts.push({ headers: options.headers, form: Object.fromEntries(new URLSearchParams(String(options.body))) });
    return reply();
  };
  installAccountReadFixtures(prisma);
});
after(async () => {
  globalThis.fetch = nativeFetch; nodemailer.createTransport = originalTransport;
  for (const [key, value] of Object.entries(savedEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await prisma.$disconnect();
});
const request = (extra = {}) => requestLoginOtp({ mobile: '+8801711000001', users: [user], backendSms: true, ...extra });

test('only Bangladeshi mobile numbers qualify', () => {
  for (const mobile of ['+8801711000001', '+8801311000001', '+8801911000001']) assert.equal(isBangladeshiMobile(mobile), true, mobile);
  for (const mobile of ['+8801211000001', '+880171100000', '+88017110000012', '+14155550100', '01711000001']) assert.equal(isBangladeshiMobile(mobile), false, mobile);
});

test('a Bangladeshi mobile gets the BulkSMSBD OTP format over an HTTPS POST, with no reCAPTCHA step', async () => {
  const response = await request();
  assert.deepEqual(response, { sent: true, emailed: false, delivery: 'sms', sms_limit_reached: false });
  assert.equal(posts.length, 1); assert.equal(firebase.length, 0); assert.equal(emails.length, 0);
  const { form } = posts[0];
  assert.deepEqual(Object.keys(form).sort(), ['api_key', 'message', 'number', 'senderid', 'type']);
  assert.equal(form.api_key, 'test-bulksms-key'); assert.equal(form.type, 'text'); assert.equal(form.number, '8801711000001'); assert.equal(form.senderid, '8809617644688');
  const code = form.message.match(/^Your Fund Nesta OTP is (\d{6})$/)?.[1];
  assert.ok(code, form.message); assert.equal(otpSmsText(code), form.message);
  assert.equal(otpRows.length, 1); assert.equal(otpRows[0].mobile, 'sms:+8801711000001');
  assert.equal(await bcrypt.compare(code, otpRows[0].codeHash), true);
  assert.equal(JSON.stringify(response).includes(code), false);
  assert.equal(usage.get('tenant:tenant-a:' + smsDay()), 1); assert.equal(usage.get('provider:bulksmsbd:' + smsDay()), 1);
});

test('older app builds and non-Bangladeshi numbers keep the Firebase flow', async () => {
  assert.equal((await request({ backendSms: undefined })).delivery, 'recaptcha');
  assert.equal((await request({ mobile: '+14155550100' })).delivery, 'recaptcha');
  delete process.env.BULKSMSBD_API_KEY;
  assert.equal((await request()).delivery, 'recaptcha');
  assert.equal(posts.length, 0);
});

test('an SMS BulkSMSBD refuses costs nothing; a timed-out one keeps its slot because it may have arrived', async () => {
  const day = smsDay();
  reply = () => Response.json({ response_code: 1007, error_message: 'Balance Insufficient' });
  const rejected = await request();
  assert.equal(rejected.delivery, 'email'); assert.equal(rejected.sms_limit_reached, false); assert.equal(emails.length, 1);
  assert.equal(usage.get('tenant:tenant-a:' + day), 0); assert.equal(usage.get('provider:bulksmsbd:' + day), 0);
  // Refusals never add up to "Daily SMS limit reached".
  for (let i = 0; i < 3; i++) await assert.rejects(request({ users: [], signup: true }), error => error.statusCode === 503);
  reply = () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); };
  assert.equal((await request()).delivery, 'email'); assert.equal(usage.get('tenant:tenant-a:' + day), 1); assert.equal(usage.get('provider:bulksmsbd:' + day), 1);
  reply = () => new Response('<html>gateway error</html>', { status: 200 });
  await assert.rejects(request({ users: [], signup: true, mobile: '+8801711000009' }), error => error.statusCode === 503);
  // An unreadable reply is not a refusal: the SMS may have gone out, so the number's slot stays used.
  assert.equal(usage.get(`signup:${createHash('sha256').update('+8801711000009').digest('hex')}:${day}`), 1);
});

test('the two-per-organization daily allowance still applies', async () => {
  assert.equal((await request()).delivery, 'sms');
  assert.equal((await request()).delivery, 'sms');
  const third = await request();
  assert.equal(third.delivery, 'email'); assert.equal(third.sms_limit_reached, true); assert.equal(posts.length, 2);
});

test('the platform-wide daily cap protects the SMS balance', async () => {
  process.env.BULKSMSBD_DAILY_LIMIT = '1';
  assert.equal((await request()).delivery, 'sms');
  const capped = await request({ users: [{ ...user, id: 'other', tenantId: 'tenant-b', email: 'other@example.test' }] });
  assert.equal(capped.delivery, 'email'); assert.equal(capped.sms_limit_reached, false); assert.equal(posts.length, 1);
  // Hitting the platform cap must not use up the organization's or the new number's own allowance.
  assert.equal(usage.get('tenant:tenant-b:' + smsDay()) ?? 0, 0);
  for (let i = 0; i < 3; i++) await assert.rejects(request({ users: [], signup: true, mobile: '+8801913000001' }), error => error.statusCode === 503);
  assert.equal([...usage.keys()].some(key => key.startsWith('signup:') && usage.get(key) > 0), false);
});

test('reservations are all or nothing and say which allowance is full', async () => {
  const day = '2026-12-07';
  usage.set('b:' + day, 2);
  assert.deepEqual(await reserveSmsScopes([{ scope: 'a', limit: 2 }, { scope: 'b', limit: 2 }], day), { ok: false, full: 'b' });
  assert.equal(usage.get('a:' + day) ?? 0, 0);
  assert.deepEqual(await reserveSmsScopes([{ scope: 'a', limit: 2 }, { scope: 'c', limit: 500 }], day), { ok: true });
  assert.equal(usage.get('a:' + day), 1); assert.equal(usage.get('c:' + day), 1);
});

test('SMS codes are looked up only under their exact sms: key', async () => {
  assert.equal(smsOtpContact('+880 1711-000001'), 'sms:+8801711000001');
  const lookups = [];
  prisma.otpCode.findFirst = async ({ where }) => { lookups.push(where.mobile); return null; };
  assert.equal(await verifyOtp('sms:+8801711000001', '123456'), false);
  assert.equal(await verifyOtp('+8801711000001', '123456'), false);
  assert.equal(lookups[0], 'sms:+8801711000001');
  assert.ok(Array.isArray(lookups[1].in)); assert.ok(lookups[1].in.every(value => !value.startsWith('sms:')));
});

test('a database check that rejects the platform cap row falls back to email instead of failing the login', async () => {
  const reserve = prisma.$queryRaw;
  prisma.$queryRaw = async (strings, scope, day, limit) => {
    if (scope === 'provider:bulksmsbd') throw Object.assign(new Error('violates check constraint "sms_daily_usage_count_check"'), { code: 'P2010', meta: { code: '23514' } });
    return reserve(strings, scope, day, limit);
  };
  const response = await request();
  assert.equal(response.delivery, 'email'); assert.equal(response.sms_limit_reached, false); assert.equal(posts.length, 0); assert.equal(emails.length, 1);
  for (let i = 0; i < 3; i++) await assert.rejects(request({ users: [], signup: true }), error => error.statusCode === 503);
  assert.equal([...usage.values()].some(count => count > 0), false);
});

test('the scope-limits migration replaces the 0-2 check with a non-negative one', async () => {
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(new URL('../prisma/migrations/20261207180000_sms_usage_scope_limits/migration.sql', import.meta.url), 'utf8');
  assert.match(sql, /DROP CONSTRAINT IF EXISTS "sms_daily_usage_count_check"/);
  assert.match(sql, /CHECK \("count" >= 0\)/);
});
