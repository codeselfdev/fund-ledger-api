import { timingSafeEqual } from "node:crypto";

/**
 * Demo accounts (store review, sales presentations). DEMO_ACCOUNT_EMAIL holds one address or a
 * comma-separated list. With DEMO_ACCOUNT_OTP also set, email OTP login for exactly those
 * addresses accepts the fixed code from the environment and no email is sent. Every other
 * address keeps the normal random, emailed, single-use codes.
 * Leave either variable empty to switch the demo login off.
 */
export function demoAccountConfig(): { emails: string[]; otp: string } | null {
  const emails = (process.env.DEMO_ACCOUNT_EMAIL ?? "").split(",").map(email => email.trim().toLowerCase()).filter(Boolean);
  const otp = process.env.DEMO_ACCOUNT_OTP?.trim();
  if (!emails.length || !otp) return null;
  if (!/^\d{6}$/.test(otp)) {
    console.error("[auth] DEMO_ACCOUNT_OTP must be exactly 6 digits; demo login is disabled");
    return null;
  }
  return { emails, otp };
}

export function isDemoEmail(email: string) {
  return demoAccountConfig()?.emails.includes(email.trim().toLowerCase()) ?? false;
}

/** True only for a demo email's namespaced OTP contact and the configured code. */
export function verifyDemoOtp(contact: string, code: string) {
  const config = demoAccountConfig();
  if (!config || !config.emails.some(email => contact === `email:${email}`)) return false;
  const given = Buffer.from(code), expected = Buffer.from(config.otp);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
