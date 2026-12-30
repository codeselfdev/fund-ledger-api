import http2 from "node:http2";
import jwt from "jsonwebtoken";

/**
 * Direct Apple Push Notification service (APNs) delivery for the iOS app.
 *
 * The mobile app registers with expo-notifications' native device token: an FCM
 * registration token on Android, but a raw 64-hex APNs token on iOS. FCM cannot
 * deliver to raw APNs tokens, so iOS tokens are sent here with the team's .p8
 * auth key (token-based APNs auth) and Android tokens keep going through FCM.
 */

export const APNS_DEFAULT_BUNDLE_ID = "com.fundnesta.appnesta.app";

export enum ApnsEnvironment {
  Production = "production",
  Sandbox = "sandbox",
  /** Production first; a BadDeviceToken there is retried on sandbox (Xcode debug builds). */
  Auto = "auto"
}

const APNS_HOSTS: Record<ApnsEnvironment.Production | ApnsEnvironment.Sandbox, string> = {
  [ApnsEnvironment.Production]: "https://api.push.apple.com",
  [ApnsEnvironment.Sandbox]: "https://api.sandbox.push.apple.com"
};

export enum ApnsReason {
  BadDeviceToken = "BadDeviceToken",
  Unregistered = "Unregistered",
  ExpiredToken = "ExpiredToken"
}

/** Reasons after which the token itself is dead and should be cleared. */
const DEAD_TOKEN_REASONS = new Set<string>([ApnsReason.BadDeviceToken, ApnsReason.Unregistered, ApnsReason.ExpiredToken]);

const APNS_TOKEN_PATTERN = /^[0-9a-f]{64}$/i;

/** iOS devices register 32-byte APNs tokens (64 hex chars); FCM tokens are longer and never pure hex. */
export function isApnsDeviceToken(token: string): boolean {
  return APNS_TOKEN_PATTERN.test(token.trim());
}

export type ApnsConfig = {
  teamId: string;
  keyId: string;
  privateKey: string;
  bundleId: string;
  environment: ApnsEnvironment;
};

function readEnvironment(raw: string | undefined): ApnsEnvironment {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === ApnsEnvironment.Production) return ApnsEnvironment.Production;
  if (value === ApnsEnvironment.Sandbox) return ApnsEnvironment.Sandbox;
  return ApnsEnvironment.Auto;
}

/** Reads APNS_* settings; returns null with a reason when iOS push is not configured. */
export function readApnsConfig(env: NodeJS.ProcessEnv = process.env): { config: ApnsConfig | null; reason?: string } {
  const teamId = env.APNS_TEAM_ID?.trim();
  const keyId = env.APNS_KEY_ID?.trim();
  // Accept the .p8 contents with real newlines or with \n escapes (one-line env values).
  const privateKey = env.APNS_PRIVATE_KEY?.replace(/\\n/g, "\n").trim();
  if (!teamId || !keyId || !privateKey) {
    return { config: null, reason: "apns_not_configured" };
  }
  if (!privateKey.includes("BEGIN PRIVATE KEY")) {
    return { config: null, reason: "apns_private_key_invalid" };
  }
  return {
    config: {
      teamId,
      keyId,
      privateKey,
      bundleId: env.APNS_BUNDLE_ID?.trim() || APNS_DEFAULT_BUNDLE_ID,
      environment: readEnvironment(env.APNS_ENVIRONMENT)
    }
  };
}

let cachedJwt: { value: string; issuedAt: number; keyId: string; teamId: string } | null = null;

/** Apple accepts a provider token for up to an hour and throttles refreshes under 20 minutes. */
export function apnsProviderToken(config: ApnsConfig, nowMs = Date.now()): string {
  if (cachedJwt && cachedJwt.keyId === config.keyId && cachedJwt.teamId === config.teamId && nowMs - cachedJwt.issuedAt < 45 * 60 * 1000) {
    return cachedJwt.value;
  }
  const issuedAtSeconds = Math.floor(nowMs / 1000);
  const value = jwt.sign({ iss: config.teamId, iat: issuedAtSeconds }, config.privateKey, {
    algorithm: "ES256",
    header: { alg: "ES256", kid: config.keyId }
  });
  cachedJwt = { value, issuedAt: nowMs, keyId: config.keyId, teamId: config.teamId };
  return value;
}

export type ApnsMessageInput = {
  title: string;
  body: string;
  data?: Record<string, string>;
  /** Bundled sound name without extension, as used for Android channels. */
  sound?: string;
  imageUrl?: string;
  highPriority?: boolean;
};

/**
 * expo-notifications on iOS exposes `userInfo.body` as `content.data` for remote
 * notifications, so data goes under `body` (and at the top level for background handlers).
 */
export function buildApnsPayload(input: ApnsMessageInput): Record<string, unknown> {
  const data = { ...(input.data ?? {}), ...(input.imageUrl ? { image_url: input.imageUrl } : {}) };
  return {
    aps: {
      alert: { title: input.title, body: input.body },
      sound: input.sound ? `${input.sound}.wav` : "default",
      ...(input.imageUrl ? { "mutable-content": 1 } : {})
    },
    ...data,
    body: data
  };
}

export type ApnsSendOutcome = { status: number; reason?: string };

/** One HTTP/2 POST per device. Injected in tests. */
export type ApnsTransport = {
  send(host: string, token: string, headers: Record<string, string>, payload: string): Promise<ApnsSendOutcome>;
  close(): void;
};

export function createHttp2Transport(): ApnsTransport {
  const sessions = new Map<string, http2.ClientHttp2Session>();
  const session = (host: string) => {
    let current = sessions.get(host);
    if (!current || current.closed || current.destroyed) {
      current = http2.connect(host);
      current.on("error", () => sessions.delete(host));
      sessions.set(host, current);
    }
    return current;
  };
  return {
    send(host, token, headers, payload) {
      return new Promise((resolve) => {
        let settled = false;
        const done = (outcome: ApnsSendOutcome) => { if (!settled) { settled = true; resolve(outcome); } };
        try {
          const request = session(host).request({ ":method": "POST", ":path": `/3/device/${token}`, ...headers });
          let status = 0;
          let raw = "";
          request.setEncoding("utf8");
          request.setTimeout(15_000, () => { request.close(); done({ status: 0, reason: "timeout" }); });
          request.on("response", (responseHeaders) => { status = Number(responseHeaders[":status"] ?? 0); });
          request.on("data", (chunk: string) => { raw += chunk; });
          request.on("end", () => {
            let reason: string | undefined;
            if (raw) {
              try { reason = (JSON.parse(raw) as { reason?: string }).reason; } catch { reason = undefined; }
            }
            done({ status, ...(reason ? { reason } : {}) });
          });
          request.on("error", () => done({ status: 0, reason: "network_error" }));
          request.end(payload);
        } catch {
          done({ status: 0, reason: "network_error" });
        }
      });
    },
    close() {
      for (const current of sessions.values()) current.close();
      sessions.clear();
    }
  };
}

export type ApnsBatchResult = {
  sent_count: number;
  failed_count: number;
  invalid_tokens: string[];
  skipped: boolean;
  reason?: string;
};

export async function sendApnsMessages(
  tokens: string[],
  input: ApnsMessageInput,
  options: { config?: ApnsConfig | null; transport?: ApnsTransport; nowMs?: number } = {}
): Promise<ApnsBatchResult> {
  const unique = [...new Set(tokens.map((token) => token.trim()).filter(isApnsDeviceToken))];
  if (unique.length === 0) return { sent_count: 0, failed_count: 0, invalid_tokens: [], skipped: true, reason: "no_recipient_tokens" };

  const resolved = options.config === undefined ? readApnsConfig() : { config: options.config, reason: options.config ? undefined : "apns_not_configured" };
  const config = resolved.config;
  // Not configured: skip without marking tokens invalid, so iOS devices keep their registration.
  if (!config) return { sent_count: 0, failed_count: unique.length, invalid_tokens: [], skipped: true, reason: resolved.reason ?? "apns_not_configured" };

  let providerToken: string;
  try {
    providerToken = apnsProviderToken(config, options.nowMs);
  } catch {
    return { sent_count: 0, failed_count: unique.length, invalid_tokens: [], skipped: true, reason: "apns_private_key_invalid" };
  }

  const headers = {
    authorization: `bearer ${providerToken}`,
    "apns-topic": config.bundleId,
    "apns-push-type": "alert",
    "apns-priority": input.highPriority === false ? "5" : "10"
  };
  const payload = JSON.stringify(buildApnsPayload(input));
  const hosts = config.environment === ApnsEnvironment.Auto
    ? [APNS_HOSTS[ApnsEnvironment.Production], APNS_HOSTS[ApnsEnvironment.Sandbox]]
    : [APNS_HOSTS[config.environment]];

  const transport = options.transport ?? createHttp2Transport();
  let sent = 0;
  let failed = 0;
  let authFailure: string | undefined;
  const invalid: string[] = [];
  try {
    for (let i = 0; i < unique.length; i += 20) {
      await Promise.all(unique.slice(i, i + 20).map(async (token) => {
        let outcome: ApnsSendOutcome = { status: 0 };
        for (const host of hosts) {
          outcome = await transport.send(host, token, headers, payload);
          // A sandbox token sent to production answers BadDeviceToken; try the next host before giving up.
          if (outcome.status === 400 && outcome.reason === ApnsReason.BadDeviceToken) continue;
          break;
        }
        if (outcome.status === 200) { sent += 1; return; }
        failed += 1;
        if (outcome.status === 403) authFailure = outcome.reason ?? "apns_auth_failed";
        if (outcome.status === 410 || (outcome.reason && DEAD_TOKEN_REASONS.has(outcome.reason))) invalid.push(token);
      }));
    }
  } finally {
    if (!options.transport) transport.close();
  }
  if (authFailure) console.error("[push] APNs rejected the provider token; check APNS_TEAM_ID, APNS_KEY_ID and APNS_PRIVATE_KEY", { reason: authFailure });
  return { sent_count: sent, failed_count: failed, invalid_tokens: invalid, skipped: false, ...(authFailure ? { reason: authFailure } : {}) };
}
