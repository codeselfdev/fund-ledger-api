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

test('accepts the same code for every listed demo email and nothing else', () => {
  process.env.DEMO_ACCOUNT_EMAIL = 'demo@appnesta.com, Demo.Member@appnesta.com,'; process.env.DEMO_ACCOUNT_OTP = '246810';
  for (const email of ['demo@appnesta.com', 'demo.member@appnesta.com']) {
    assert.equal(isDemoEmail(email), true);
    assert.equal(verifyDemoOtp(`email:${email}`, '246810'), true);
    assert.equal(verifyDemoOtp(`email:${email}`, '000000'), false);
  }
  for (const contact of ['email:', 'email:member@appnesta.com', 'email:demo@appnesta.com, demo.member@appnesta.com', 'email:xdemo@appnesta.com']) assert.equal(verifyDemoOtp(contact, '246810'), false);
  assert.equal(isDemoEmail(''), false);
});
