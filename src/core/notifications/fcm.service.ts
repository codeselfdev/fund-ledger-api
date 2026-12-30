import { getMessaging } from "firebase-admin/messaging";
import { getFirebaseAdminApp, getFirebaseAdminInitError } from "../firebase/admin.js";
import { isApnsDeviceToken, sendApnsMessages } from "./apns.service.js";

type PushMessageInput = {
  tokens: string[];
  title: string;
  body: string;
  imageUrl?: string;
  data?: Record<string, string>;
  /** Android channel created by the app (carries sound + importance) and a bundled sound name. */
  androidChannelId?: string;
  sound?: string;
  highPriority?: boolean;
};

type PushMessageResult = {
  sent_count: number;
  failed_count: number;
  invalid_tokens: string[];
  skipped: boolean;
  reason?: string;
};

function chunks<T>(items: T[], size: number) {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

/** Android (FCM) tokens go through Firebase; raw iOS APNs tokens go straight to Apple. */
export async function sendPushMessage(input: PushMessageInput): Promise<PushMessageResult> {
  const tokens = input.tokens.filter((token) => token.trim().length > 0);
  const apnsTokens = tokens.filter(isApnsDeviceToken);
  const fcmTokens = tokens.filter((token) => !isApnsDeviceToken(token));
  if (apnsTokens.length === 0) return sendFcmMessage({ ...input, tokens: fcmTokens });

  const [fcm, apns] = await Promise.all([
    sendFcmMessage({ ...input, tokens: fcmTokens }),
    sendApnsMessages(apnsTokens, {
      title: input.title,
      body: input.body,
      data: input.data,
      sound: input.sound,
      imageUrl: input.imageUrl,
      highPriority: input.highPriority
    })
  ]);
  const reasons = [fcm.reason, apns.reason].filter((reason): reason is string => Boolean(reason) && reason !== "no_recipient_tokens");
  return {
    sent_count: fcm.sent_count + apns.sent_count,
    failed_count: fcm.failed_count + apns.failed_count,
    invalid_tokens: [...new Set([...fcm.invalid_tokens, ...apns.invalid_tokens])],
    skipped: fcm.skipped && apns.skipped,
    ...(reasons.length ? { reason: reasons.join(",") } : {})
  };
}

async function sendFcmMessage(input: PushMessageInput): Promise<PushMessageResult> {
  const uniqueTokens = [...new Set(input.tokens.filter((token) => token.trim().length > 0))];
  if (uniqueTokens.length === 0) {
    return {
      sent_count: 0,
      failed_count: 0,
      invalid_tokens: [],
      skipped: true,
      reason: "no_recipient_tokens"
    };
  }

  const app = getFirebaseAdminApp();
  if (!app) {
    return {
      sent_count: 0,
      failed_count: uniqueTokens.length,
      invalid_tokens: [],
      skipped: true,
      reason: getFirebaseAdminInitError() ?? "fcm_not_configured"
    };
  }

  let sentCount = 0;
  let failedCount = 0;
  const invalidTokens: string[] = [];

  for (const tokenGroup of chunks(uniqueTokens, 500)) {
    const batch = await getMessaging(app).sendEachForMulticast({
      tokens: tokenGroup,
      notification: {
        title: input.title,
        body: input.body,
        ...(input.imageUrl ? { imageUrl: input.imageUrl } : {})
      },
      ...(input.imageUrl || input.androidChannelId || input.sound || input.highPriority ? {
        android: {
          ...(input.highPriority ? { priority: "high" as const } : {}),
          notification: {
            ...(input.imageUrl ? { imageUrl: input.imageUrl } : {}),
            ...(input.androidChannelId ? { channelId: input.androidChannelId } : {}),
            ...(input.sound ? { sound: input.sound } : {})
          }
        },
        apns: {
          payload: { aps: { ...(input.imageUrl ? { mutableContent: true } : {}), ...(input.sound ? { sound: `${input.sound}.wav` } : {}) } },
          ...(input.highPriority ? { headers: { "apns-priority": "10" } } : {}),
          ...(input.imageUrl ? { fcmOptions: { imageUrl: input.imageUrl } } : {})
        }
      } : {}),
      data: input.data
    });

    sentCount += batch.successCount;
    failedCount += batch.failureCount;
    batch.responses.forEach((response, index) => {
      if (response.success) return;
      const code = response.error?.code;
      if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") {
        invalidTokens.push(tokenGroup[index] as string);
      }
    });
  }

  return {
    sent_count: sentCount,
    failed_count: failedCount,
    invalid_tokens: [...new Set(invalidTokens)],
    skipped: false
  };
}
