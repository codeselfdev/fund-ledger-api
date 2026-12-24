import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { demoAccountConfig, isDemoEmail, verifyDemoOtp } from '../dist/modules/auth/demo-account.js';

const saved = { email: process.env.DEMO_ACCOUNT_EMAIL, otp: process.env.DEMO_ACCOUNT_OTP };
afterEach(() => { process.env.DEMO_ACCOUNT_EMAIL = saved.email ?? ''; process.env.DEMO_ACCOUNT_OTP = saved.otp ?? ''; });

test('demo login is off unless both variables are set', () => {
  process.env.DEMO_ACCOUNT_EMAIL = 'hello.appnesta@gmail.com'; process.env.DEMO_ACCOUNT_OTP = '';
  assert.equal(demoAccountConfig(), null);
  assert.equal(verifyDemoOtp('email:hello.appnesta@gmail.com', '123456'), false);
});

test('rejects a code that is not 6 digits', () => {
  process.env.DEMO_ACCOUNT_EMAIL = 'hello.appnesta@gmail.com'; process.env.DEMO_ACCOUNT_OTP = '1234';
  assert.equal(demoAccountConfig(), null);
});

test('accepts the env code only for the demo email', () => {
  process.env.DEMO_ACCOUNT_EMAIL = ' Hello.AppNesta@gmail.com '; process.env.DEMO_ACCOUNT_OTP = '246810';
  assert.equal(isDemoEmail('HELLO.appnesta@gmail.com'), true);
  assert.equal(verifyDemoOtp('email:hello.appnesta@gmail.com', '246810'), true);
  assert.equal(verifyDemoOtp('email:hello.appnesta@gmail.com', '246811'), false);
  assert.equal(verifyDemoOtp('email:someone@example.com', '246810'), false);
  assert.equal(verifyDemoOtp('sms:+8801700000000', '246810'), false);
  assert.equal(verifyDemoOtp('link:hello.appnesta@gmail.com', '246810'), false);
});
