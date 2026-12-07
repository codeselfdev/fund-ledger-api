import { createHash } from "node:crypto";
import { prisma } from "../../core/prisma/client.js";
import { ApiError, badRequest, serviceUnavailable } from "../../core/http/api-error.js";
import { createOtp, issueOtp, smsOtpContact } from "./auth.service.js";
import { BULKSMSBD_DAILY_SCOPE, bulkSmsBdConfig, isBangladeshiMobile, sendBulkSmsBdOtp } from "./bulksmsbd.js";

export const SMS_DAILY_LIMIT = 2;
export const SMS_DAY_TIMEZONE = "Asia/Dhaka";
export function smsDay(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: SMS_DAY_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

class SmsLimitReached extends Error {}

/** Atomic reservations survive restarts and serialize concurrent sends across API instances. */
export async function reserveSms(scopes: string[], day = smsDay(), limit = SMS_DAILY_LIMIT) {
  try {
    await prisma.$transaction(async tx => {
      // Consistent lock order also prevents deadlocks for shared/linked identities.
      for (const scope of [...new Set(scopes)].sort()) {
        const rows = await tx.$queryRaw<{ count: number }[]>`
          INSERT INTO sms_daily_usage (scope, day, count) VALUES (${scope}, ${day}::date, 1)
          ON CONFLICT (scope, day) DO UPDATE SET count = sms_daily_usage.count + 1
          WHERE sms_daily_usage.count < ${limit} RETURNING count`;
        if (!rows.length) throw new SmsLimitReached();
      }
    });
    return true;
  } catch (error) {
    if (error instanceof SmsLimitReached) return false;
    // A database check that is stricter than this scope's limit must not fail a login: treat it as the limit.
    if (isCheckViolation(error)) {
      console.error("[sms] sms_daily_usage check rejected a reservation; apply migration 20261207180000_sms_usage_scope_limits");
      return false;
    }
    throw error;
  }
}

function isCheckViolation(error: unknown) {
  return typeof error === "object" && error !== null && (error as { meta?: { code?: unknown } }).meta?.code === "23514";
}

type OtpUser = { id: string; tenantId: string; email: string | null };
export async function requestLoginOtp(input: {
  mobile: string; users: OtpUser[]; recaptchaToken?: string; signup?: boolean;
  /** The app can verify a server-issued SMS code (newer builds). Older builds only understand Firebase SMS. */
  backendSms?: boolean;
}) {
  const { mobile, users } = input;
  const apiKey = process.env.FIREBASE_WEB_API_KEY?.trim();
  // Bangladeshi mobiles get their code from BulkSMSBD: no reCAPTCHA step, the server issues and checks the code.
  const bulkSms = input.backendSms && isBangladeshiMobile(mobile) ? bulkSmsBdConfig() : null;
  const scopes = [...new Set(users.map(user => `tenant:${user.tenantId}`))];
  // Before signup there is no tenant yet. Bound retries using a hashed phone scope.
  if (!scopes.length) scopes.push(`signup:${createHash("sha256").update(mobile).digest("hex")}`);

  const sendEmail = async (limited: boolean) => {
    if (!users.length) {
      if (limited) throw new ApiError(429, "SMS_DAILY_LIMIT", "Daily SMS limit reached. Continue with Google or try again tomorrow.");
      throw serviceUnavailable("SMS delivery is unavailable. Continue with Google or try again later.");
    }
    const emails = new Set(users.map(user => user.email?.trim().toLowerCase() ?? ""));
    if (users.length > 1 && emails.size > 1) {
      throw badRequest("This mobile is shared by multiple accounts. Continue with Google to sign in safely.");
    }
    const email = users[0]?.email;
    if (!email && limited) throw new ApiError(429, "SMS_DAILY_LIMIT", "Your organization has used its 2 SMS for today and this account has no email. Continue with Google or try again tomorrow.");
    if (!email) throw serviceUnavailable("SMS delivery is unavailable and this account has no email. Continue with Google.");
    const otp = await issueOtp(mobile, email);
    if (!otp.emailed) {
      throw serviceUnavailable(email ? "Could not deliver the code by email. Please try again later." : "SMS delivery is unavailable and this account has no email. Continue with Google.");
    }
    const masked = email ? email.replace(/^(.)(.*)(@.*)$/, "$1***$3") : undefined;
    return { sent: true, emailed: otp.emailed, delivery: "email" as const, sms_limit_reached: limited,
      ...(masked ? { masked_email: masked } : {}) };
  };

  if (!apiKey && !bulkSms) return sendEmail(false);
  const day = smsDay();
  // Avoid asking for reCAPTCHA when email fallback is already known to be necessary.
  const used = await prisma.smsDailyUsage.findMany({ where: { scope: { in: scopes }, day: new Date(`${day}T00:00:00Z`) } });
  if (used.some(row => row.count >= SMS_DAILY_LIMIT)) return sendEmail(true);

  if (bulkSms) {
    if (!await reserveSms(scopes, day)) return sendEmail(true);
    // A platform-wide daily cap protects the SMS balance from scripted requests.
    if (!await reserveSms([BULKSMSBD_DAILY_SCOPE], day, bulkSms.dailyLimit)) {
      console.error("[sms] BulkSMSBD daily cap reached; using email fallback");
      return sendEmail(false);
    }
    // SMS codes live under their own key: they prove the phone, unlike codes sent to an account email.
    const code = await createOtp(smsOtpContact(mobile));
    const result = await sendBulkSmsBdOtp(bulkSms, mobile, code);
    // Keep reservations on failure: the provider may already have accepted the SMS.
    if (!result.ok) {
      console.error(`[sms] BulkSMSBD did not accept the OTP (${result.reason})`);
      return sendEmail(false);
    }
    return { sent: true, emailed: false, delivery: "sms" as const, sms_limit_reached: false };
  }
  if (!apiKey) return sendEmail(false);
  if (!input.recaptchaToken) return { sent: false, delivery: "recaptcha" as const, emailed: false };
  if (!await reserveSms(scopes, day)) return sendEmail(true);

  // Keep reservations on timeout/failure: the provider may already have accepted the SMS.
  let response: Response;
  try {
    response = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:sendVerificationCode?key=${encodeURIComponent(apiKey)}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phoneNumber: mobile, recaptchaToken: input.recaptchaToken }),
      signal: AbortSignal.timeout(15_000)
    });
  } catch {
    return sendEmail(false);
  }
  if (!response.ok) return sendEmail(false);
  const payload = await response.json() as { sessionInfo?: string };
  if (!payload.sessionInfo) throw serviceUnavailable("SMS verification could not be started. Please try again later.");
  return { sent: true, emailed: false, delivery: "sms" as const, verification_id: payload.sessionInfo, sms_limit_reached: false };
}

/** Email OTPs work for existing accounts and unregistered addresses alike. */
export async function requestEmailOtp(email: string) {
  const normalized = email.trim().toLowerCase();
  const otp = await issueOtp(`email:${normalized}`, normalized);
  if (!otp.emailed) throw serviceUnavailable("Could not deliver the email code. Please try again later.");
  return { sent: true, delivery: "email" as const, emailed: otp.emailed };
}
