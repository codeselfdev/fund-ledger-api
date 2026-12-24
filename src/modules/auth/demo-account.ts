import { timingSafeEqual } from "node:crypto";

/**
 * Demo / store-review account. When DEMO_ACCOUNT_EMAIL and DEMO_ACCOUNT_OTP are both set,
 * email OTP login for that one address accepts the fixed code from the environment and no
 * email is sent. Every other address keeps the normal random, emailed, single-use codes.
 * Leave either variable empty to switch the demo login off.
 */
export function demoAccountConfig(): { email: string; otp: string } | null {
  const email = process.env.DEMO_ACCOUNT_EMAIL?.trim().toLowerCase();
  const otp = process.env.DEMO_ACCOUNT_OTP?.trim();
  if (!email || !otp) return null;
  if (!/^\d{6}$/.test(otp)) {
    console.error("[auth] DEMO_ACCOUNT_OTP must be exactly 6 digits; demo login is disabled");
    return null;
  }
  return { email, otp };
}

export function isDemoEmail(email: string) {
  const config = demoAccountConfig();
  return Boolean(config && config.email === email.trim().toLowerCase());
}

/** True only for the demo email's namespaced OTP contact and the configured code. */
export function verifyDemoOtp(contact: string, code: string) {
  const config = demoAccountConfig();
  if (!config || contact !== `email:${config.email}`) return false;
  const given = Buffer.from(code), expected = Buffer.from(config.otp);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
