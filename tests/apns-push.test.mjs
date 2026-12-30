import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import jwt from 'jsonwebtoken';
Object.assign(process.env, { DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/no_database', JWT_SECRET: 'synthetic-apns-test' });
for (const key of ['APNS_TEAM_ID', 'APNS_KEY_ID', 'APNS_PRIVATE_KEY', 'APNS_BUNDLE_ID', 'APNS_ENVIRONMENT']) delete process.env[key];
const apns = await import('../dist/core/notifications/apns.service.js');
const { sendPushMessage } = await import('../dist/core/notifications/fcm.service.js');

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const iosToken = 'a'.repeat(32) + '0123456789abcdef0123456789abcdef';
const fcmToken = 'dXyZ123:APA91bH' + 'k'.repeat(140);
const config = { teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey: pem, bundleId: 'com.fundnesta.appnesta.app', environment: apns.ApnsEnvironment.Auto };

function fakeTransport(answers) {
  const calls = [];
  return { calls, transport: { send: async (host, token, headers, payload) => { calls.push({ host, token, headers, payload: JSON.parse(payload) }); return answers(host, token); }, close() {} } };
}

test('iOS APNs tokens are told apart from FCM registration tokens', () => {
  assert.equal(apns.isApnsDeviceToken(iosToken), true);
  assert.equal(apns.isApnsDeviceToken(iosToken.toUpperCase()), true);
  assert.equal(apns.isApnsDeviceToken(fcmToken), false);
  assert.equal(apns.isApnsDeviceToken('abc'), false);
});

test('the payload carries data under body, where expo-notifications reads it on iOS', () => {
  const payload = apns.buildApnsPayload({ title: 'Due today', body: 'Pay 25,000', sound: 'payment_reminder', data: { type: 'payment.reminder', project_id: 'p1' } });
  assert.deepEqual(payload.aps.alert, { title: 'Due today', body: 'Pay 25,000' });
  assert.equal(payload.aps.sound, 'payment_reminder.wav');
  assert.deepEqual(payload.body, { type: 'payment.reminder', project_id: 'p1' });
  assert.equal(payload.type, 'payment.reminder');
  assert.equal(apns.buildApnsPayload({ title: 't', body: 'b' }).aps.sound, 'default');
});

test('the provider token is ES256 with the key id and team id', () => {
  const token = apns.apnsProviderToken(config, Date.now());
  const decoded = jwt.verify(token, publicKey.export({ type: 'spki', format: 'pem' }), { algorithms: ['ES256'], complete: true });
  assert.equal(decoded.header.kid, 'KEY1234567');
  assert.equal(decoded.payload.iss, 'TEAM123456');
});

test('a sandbox token is retried on sandbox, a dead token is reported, and headers name the app', async () => {
  const dead = 'b'.repeat(64);
  const { calls, transport } = fakeTransport((host, token) => {
    if (token === dead) return { status: 410, reason: 'Unregistered' };
    return host.includes('sandbox') ? { status: 200 } : { status: 400, reason: 'BadDeviceToken' };
  });
  const result = await apns.sendApnsMessages([iosToken, dead, fcmToken], { title: 'Hi', body: 'There', data: { type: 'x' } }, { config, transport });
  assert.equal(result.sent_count, 1);
  assert.equal(result.failed_count, 1);
  assert.deepEqual(result.invalid_tokens, [dead]);
  assert.equal(calls.filter(call => call.token === iosToken).length, 2);
  assert.equal(calls.some(call => call.token === fcmToken), false);
  assert.equal(calls[0].headers['apns-topic'], 'com.fundnesta.appnesta.app');
  assert.equal(calls[0].headers['apns-push-type'], 'alert');
  assert.match(calls[0].headers.authorization, /^bearer /);
});

test('a token bad on both hosts is cleared; an auth failure is not blamed on the token', async () => {
  const bad = fakeTransport(() => ({ status: 400, reason: 'BadDeviceToken' }));
  assert.deepEqual((await apns.sendApnsMessages([iosToken], { title: 't', body: 'b' }, { config, transport: bad.transport })).invalid_tokens, [iosToken]);
  const auth = fakeTransport(() => ({ status: 403, reason: 'InvalidProviderToken' }));
  const result = await apns.sendApnsMessages([iosToken], { title: 't', body: 'b' }, { config, transport: auth.transport });
  assert.deepEqual(result.invalid_tokens, []);
  assert.equal(result.reason, 'InvalidProviderToken');
});

test('settings come from APNS_* variables, with one-line \\n keys accepted', () => {
  assert.equal(apns.readApnsConfig({}).config, null);
  const { config: read } = apns.readApnsConfig({ APNS_TEAM_ID: 'T', APNS_KEY_ID: 'K', APNS_PRIVATE_KEY: pem.replace(/\n/g, '\\n'), APNS_ENVIRONMENT: 'production' });
  assert.equal(read.bundleId, 'com.fundnesta.appnesta.app');
  assert.equal(read.environment, 'production');
  assert.match(read.privateKey, /\n/);
  assert.equal(apns.readApnsConfig({ APNS_TEAM_ID: 'T', APNS_KEY_ID: 'K', APNS_PRIVATE_KEY: 'nonsense' }).reason, 'apns_private_key_invalid');
});

test('without APNs settings, iOS tokens are skipped and never cleared', async () => {
  const result = await sendPushMessage({ tokens: [iosToken], title: 'Hi', body: 'There' });
  assert.deepEqual(result.invalid_tokens, []);
  assert.equal(result.sent_count, 0);
  assert.equal(result.skipped, true);
  assert.match(result.reason, /apns_not_configured/);
});
