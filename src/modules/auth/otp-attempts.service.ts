/**
 * Wrong one-time codes (SMS, email and email-fallback codes) are limited per login contact:
 * - 5 wrong codes a day (Asia/Dhaka day). After that the contact waits until tomorrow.
 * - 10 wrong codes in a row, across days, lock the contact until support unlocks it.
 * A correct code resets the in-a-row count. An attempt is reserved before the code is checked,
 * so parallel guesses can never go past either limit.
 */
import { prisma } from "../../core/prisma/client.js";
import { ApiError } from "../../core/http/api-error.js";
import { canonicalMobile } from "./auth.service.js";
import { smsDay } from "./otp-delivery.service.js";

export const OTP_DAILY_FAILURE_LIMIT = 5;
export const OTP_LOCK_FAILURE_LIMIT = 10;

export enum OtpAttemptError {
  Invalid = "OTP_INVALID",
  DailyLimit = "OTP_DAILY_LIMIT",
  Locked = "OTP_LOCKED",
}

export const OTP_DAILY_LIMIT_MESSAGE = "Too many wrong codes today. Try again tomorrow, or continue with Google.";
export const OTP_LOCKED_MESSAGE = "This login is locked after 10 wrong codes in a row. Contact support to unlock it.";

/** The contact the person typed to sign in: "mobile:+8801…" or "email:name@example.com". */
export function otpGuardContact(input: { mobile?: string | null; email?: string | null }) {
  if (input.email?.trim()) return `email:${input.email.trim().toLowerCase()}`;
  if (input.mobile?.trim()) return `mobile:${canonicalMobile(input.mobile)}`;
  throw new Error("otpGuardContact needs a mobile or an email");
}

type GuardRow = { day: Date | string; day_failures: number; consecutive_failures: number };
const dayText = (value: Date | string) => typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10);

function blockedError(row: GuardRow | undefined, day: string) {
  if (!row) return null;
  if (row.consecutive_failures >= OTP_LOCK_FAILURE_LIMIT) return new ApiError(423, OtpAttemptError.Locked, OTP_LOCKED_MESSAGE);
  if (dayText(row.day) === day && row.day_failures >= OTP_DAILY_FAILURE_LIMIT) {
    return new ApiError(429, OtpAttemptError.DailyLimit, OTP_DAILY_LIMIT_MESSAGE, { attempts_left_before_lock: OTP_LOCK_FAILURE_LIMIT - row.consecutive_failures });
  }
  return null;
}

async function readGuard(contact: string) {
  const rows = await prisma.$queryRaw<GuardRow[]>`SELECT day, day_failures, consecutive_failures FROM otp_login_guards WHERE contact = ${contact}`;
  return rows[0];
}

/** Refuses to send a new code to a contact that cannot use one now, so no SMS is wasted. */
export async function assertOtpRequestAllowed(contact: string) {
  const error = blockedError(await readGuard(contact), smsDay());
  if (error) throw error;
}

/** Runs `verify` as one counted attempt. Returns when the code is right; otherwise throws the right error. */
export async function verifyOtpAttempt(contact: string, verify: () => Promise<boolean>) {
  const day = smsDay();
  // Reserve the attempt as if it fails. The WHERE clause keeps both limits under concurrency.
  const claimed = await prisma.$queryRaw<GuardRow[]>`
    INSERT INTO otp_login_guards (contact, day, day_failures, consecutive_failures, updated_at)
    VALUES (${contact}, ${day}::date, 1, 1, now())
    ON CONFLICT (contact) DO UPDATE SET
      day_failures = CASE WHEN otp_login_guards.day = EXCLUDED.day THEN otp_login_guards.day_failures + 1 ELSE 1 END,
      day = EXCLUDED.day,
      consecutive_failures = otp_login_guards.consecutive_failures + 1,
      updated_at = now()
    WHERE otp_login_guards.consecutive_failures < ${OTP_LOCK_FAILURE_LIMIT}
      AND (otp_login_guards.day <> EXCLUDED.day OR otp_login_guards.day_failures < ${OTP_DAILY_FAILURE_LIMIT})
    RETURNING day, day_failures, consecutive_failures`;
  const row = claimed[0];
  if (!row) throw blockedError(await readGuard(contact), day) ?? new ApiError(429, OtpAttemptError.DailyLimit, OTP_DAILY_LIMIT_MESSAGE);

  let valid: boolean;
  try {
    valid = await verify();
  } catch (error) {
    // Our own failure is not the person's wrong code: give the attempt back.
    await undoAttempt(contact, day, false);
    throw error;
  }
  if (valid) {
    await undoAttempt(contact, day, true);
    return;
  }

  const leftToday = OTP_DAILY_FAILURE_LIMIT - row.day_failures;
  const leftBeforeLock = OTP_LOCK_FAILURE_LIMIT - row.consecutive_failures;
  await prisma.$executeRaw`
    UPDATE otp_login_guards SET last_failed_at = now(),
      locked_at = CASE WHEN consecutive_failures >= ${OTP_LOCK_FAILURE_LIMIT} THEN COALESCE(locked_at, now()) ELSE locked_at END
    WHERE contact = ${contact}`;
  if (leftBeforeLock <= 0) throw new ApiError(423, OtpAttemptError.Locked, OTP_LOCKED_MESSAGE);
  if (leftToday <= 0) throw new ApiError(429, OtpAttemptError.DailyLimit, OTP_DAILY_LIMIT_MESSAGE, { attempts_left_before_lock: leftBeforeLock });
  const left = Math.min(leftToday, leftBeforeLock);
  const message = leftBeforeLock <= leftToday
    ? `Wrong code. ${left === 1 ? "One more wrong code" : `${left} more wrong codes`} will lock this login.`
    : `Wrong code. ${left} ${left === 1 ? "attempt" : "attempts"} left today.`;
  throw new ApiError(401, OtpAttemptError.Invalid, message, { attempts_left_today: leftToday, attempts_left_before_lock: leftBeforeLock });
}

async function undoAttempt(contact: string, day: string, correct: boolean) {
  await prisma.$executeRaw`
    UPDATE otp_login_guards SET
      day_failures = CASE WHEN day = ${day}::date THEN GREATEST(day_failures - 1, 0) ELSE day_failures END,
      consecutive_failures = CASE WHEN ${correct}::boolean THEN 0 ELSE GREATEST(consecutive_failures - 1, 0) END,
      updated_at = now()
    WHERE contact = ${contact}`;
}

export type OtpLock = {
  contact: string; kind: "mobile" | "email"; value: string; locked: boolean;
  wrong_codes_today: number; wrong_codes_in_a_row: number; locked_at: string | null; last_failed_at: string | null;
  people: string[];
};

/** Support view: locked contacts first, plus contacts that used today's wrong-code allowance. */
export async function listOtpLocks(input: { search?: string; offset?: number } = {}) {
  const day = smsDay(), search = input.search?.trim().toLowerCase() ?? "", offset = input.offset ?? 0;
  const like = `%${search.replace(/[\\%_]/g, char => `\\${char}`)}%`;
  const rows = await prisma.$queryRaw<(GuardRow & { contact: string; locked_at: Date | null; last_failed_at: Date | null })[]>`
    SELECT contact, day, day_failures, consecutive_failures, locked_at, last_failed_at FROM otp_login_guards
    WHERE (consecutive_failures >= ${OTP_LOCK_FAILURE_LIMIT} OR (day = ${day}::date AND day_failures >= ${OTP_DAILY_FAILURE_LIMIT}) OR (${search} <> '' AND consecutive_failures > 0))
      AND (${search} = '' OR contact LIKE ${like})
    ORDER BY (consecutive_failures >= ${OTP_LOCK_FAILURE_LIMIT}) DESC, last_failed_at DESC NULLS LAST
    LIMIT 51 OFFSET ${offset}`;
  const page = rows.slice(0, 50);
  const mobiles = page.filter(row => row.contact.startsWith("mobile:")).map(row => row.contact.slice(7));
  const emails = page.filter(row => row.contact.startsWith("email:")).map(row => row.contact.slice(6));
  const people = mobiles.length || emails.length ? await prisma.user.findMany({
    where: { OR: [...(mobiles.length ? [{ mobile: { in: mobiles } }] : []), ...(emails.length ? [{ email: { in: emails } }] : [])] },
    select: { name: true, mobile: true, email: true }, take: 200,
  }) : [];
  const locks: OtpLock[] = page.map(row => {
    const kind = row.contact.startsWith("email:") ? "email" as const : "mobile" as const;
    const value = row.contact.slice(kind === "email" ? 6 : 7);
    return {
      contact: row.contact, kind, value, locked: row.consecutive_failures >= OTP_LOCK_FAILURE_LIMIT,
      wrong_codes_today: dayText(row.day) === day ? row.day_failures : 0, wrong_codes_in_a_row: row.consecutive_failures,
      locked_at: row.locked_at?.toISOString() ?? null, last_failed_at: row.last_failed_at?.toISOString() ?? null,
      people: people.filter(person => kind === "email" ? person.email?.toLowerCase() === value : person.mobile === value).map(person => person.name).slice(0, 3),
    };
  });
  return { locks, next_offset: rows.length > 50 ? offset + 50 : null };
}

/** Support action: clears both counts so the person can request and enter a code again now. */
export async function unlockOtpContact(contact: string) {
  const removed = await prisma.$queryRaw<GuardRow[]>`DELETE FROM otp_login_guards WHERE contact = ${contact} RETURNING day, day_failures, consecutive_failures`;
  // `unlocked` says whether the contact was actually blocked (locked, or out of today's attempts).
  return { contact, unlocked: blockedError(removed[0], smsDay()) !== null };
}
