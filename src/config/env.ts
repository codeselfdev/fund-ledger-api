import dotenv from "dotenv";

dotenv.config();

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function optional(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseTrustProxy(value: string | undefined): boolean | number {
  if (value === undefined || value.trim() === "") {
    // Default on: one proxy hop (Coolify/Traefik/nginx). Local direct access still works.
    return 1;
  }
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  const asNumber = Number(trimmed);
  if (Number.isInteger(asNumber) && asNumber >= 0) return asNumber;
  return 1;
}

function enabled(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

function resolveUploadStorage() {
  const explicit = optional("UPLOAD_STORAGE")?.toLowerCase();
  if (explicit) return explicit;
  const hasCompleteR2Config = Boolean(
    (optional("R2_ENDPOINT") || optional("R2_ACCOUNT_ID"))
    && optional("R2_ACCESS_KEY_ID")
    && optional("R2_SECRET_ACCESS_KEY")
    && optional("R2_BUCKET")
  );
  return hasCompleteR2Config ? "r2" : "local";
}

export const env = {
  internalApiKey: optional("INTERNAL_API_KEY"),
  nodeEnv: process.env.NODE_ENV ?? "development",
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: required("DATABASE_URL"),
  jwtSecret: required("JWT_SECRET"),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? "7d",
  corsOrigin: process.env.CORS_ORIGIN ?? "*",
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  uploadStorage: resolveUploadStorage(),
  uploadLocalDir: process.env.UPLOAD_LOCAL_DIR ?? "storage/uploads",
  uploadR2: {
    accountId: optional("R2_ACCOUNT_ID"),
    endpoint: optional("R2_ENDPOINT"),
    accessKeyId: optional("R2_ACCESS_KEY_ID"),
    secretAccessKey: optional("R2_SECRET_ACCESS_KEY"),
    bucket: optional("R2_BUCKET"),
    publicUrl: optional("R2_PUBLIC_URL")
  },
  provisioningApiKeys: (process.env.PROVISIONING_API_KEYS ?? "")
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean),
  smtp: {
    host: process.env.SMTP_HOST ?? "smtp-relay.brevo.com",
    port: Number(process.env.SMTP_PORT ?? 587),
    user: optional("SMTP_USER"),
    pass: optional("SMTP_PASS"),
    from: optional("MAIL_FROM") ?? "fundnesta@appnesta.com"
  },
  whatsapp: {
    enabled: enabled(process.env.WHATSAPP_ENABLED)
  },
  app: {
    inviteUrl: optional("APP_INVITE_URL"),
    downloadUrl: optional("APP_DOWNLOAD_URL") ?? optional("PUBLIC_APP_URL"),
    /** The Android app's store page, put in every invitation email. */
    androidUrl: optional("ANDROID_APP_URL") ?? "https://play.google.com/store/apps/details?id=com.fundnesta.appnesta.app",
    /** The web app, for invitees on an iPhone or a computer. */
    webUrl: optional("WEB_APP_URL") ?? "https://fundnesta.appnesta.com"
  },
  googleOAuth: {
    clientId:
      optional("GOOGLE_OAUTH_CLIENT_ID") ??
      "953182652005-5q814sgq7bhvki19pj8lkhen1ek7dk57.apps.googleusercontent.com",
    clientSecret: optional("GOOGLE_OAUTH_CLIENT_SECRET"),
    redirectUri: optional("GOOGLE_OAUTH_REDIRECT_URI"),
    publicApiUrl: optional("PUBLIC_API_URL"),
    appRedirectAllowlist: (process.env.GOOGLE_APP_REDIRECT_ALLOWLIST ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
  }
};

export const isProduction = env.nodeEnv === "production";
