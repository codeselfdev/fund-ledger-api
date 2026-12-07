/**
 * BulkSMSBD (bulksmsbd.net) sender for login and signup codes to Bangladeshi mobiles.
 * The API key stays on the server and is sent in an HTTPS POST body, never in a URL.
 */
const DEFAULT_API_URL = "https://bulksmsbd.net/api/smsapi";
/** BulkSMSBD's "SMS Submitted Successfully" response code. Every other code is a rejection. */
export const BULKSMSBD_SUBMITTED = 202;
export const BULKSMSBD_DAILY_SCOPE = "provider:bulksmsbd";
const DEFAULT_DAILY_LIMIT = 500;

/** Grameenphone, Robi/Airtel, Banglalink and Teletalk mobiles in E.164: +8801[3-9]XXXXXXXX. */
export function isBangladeshiMobile(mobile: string) {
  return /^\+8801[3-9]\d{8}$/.test(mobile.trim());
}

export type BulkSmsBdConfig = { apiKey: string; senderId: string; url: string; dailyLimit: number };

export function bulkSmsBdConfig(): BulkSmsBdConfig | null {
  const apiKey = process.env.BULKSMSBD_API_KEY?.trim();
  const senderId = process.env.BULKSMSBD_SENDER_ID?.trim();
  if (!apiKey || !senderId) return null;
  const limit = Number.parseInt(process.env.BULKSMSBD_DAILY_LIMIT ?? "", 10);
  return {
    apiKey, senderId,
    url: process.env.BULKSMSBD_API_URL?.trim() || DEFAULT_API_URL,
    dailyLimit: Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_DAILY_LIMIT,
  };
}

/** BulkSMSBD requires OTP messages in the form "Your {Brand} OTP is XXXX". */
export function otpSmsText(code: string) {
  return `Your Fund Nesta OTP is ${code}`;
}

type BulkSmsBdReply = { response_code?: unknown; error_message?: unknown };
/** `refused`: BulkSMSBD answered that it did not accept the SMS, so nothing was sent. Timeouts and garbled replies are not refusals. */
export type BulkSmsBdResult = { ok: true } | { ok: false; refused: boolean; reason: string };

export async function sendBulkSmsBdOtp(config: BulkSmsBdConfig, mobile: string, code: string): Promise<BulkSmsBdResult> {
  const body = new URLSearchParams({
    api_key: config.apiKey, type: "text", number: mobile.replace(/\D/g, ""),
    senderid: config.senderId, message: otpSmsText(code),
  });
  let response: Response;
  try {
    response = await fetch(config.url, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body, signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    return { ok: false, refused: false, reason: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network" };
  }
  let payload: BulkSmsBdReply | null = null;
  try { payload = await response.json() as BulkSmsBdReply; } catch { /* Non-JSON reply is a rejection. */ }
  const responseCode = Number(payload?.response_code);
  if (response.ok && responseCode === BULKSMSBD_SUBMITTED) return { ok: true };
  const message = typeof payload?.error_message === "string" ? payload.error_message.slice(0, 120) : "";
  return { ok: false, refused: response.ok && Number.isFinite(responseCode),
    reason: `http ${response.status}, code ${Number.isFinite(responseCode) ? responseCode : "none"}${message ? `: ${message}` : ""}` };
}
