-- sms_daily_usage now also holds scopes with larger limits (the platform-wide BulkSMSBD cap,
-- BULKSMSBD_DAILY_LIMIT, default 500). Each scope's limit is enforced by the reservation query,
-- so the column only has to stay non-negative. The original inline check capped every row at 2.
ALTER TABLE "sms_daily_usage" DROP CONSTRAINT IF EXISTS "sms_daily_usage_count_check";
-- Safe if the old check was already dropped by hand, or this check was already added.
ALTER TABLE "sms_daily_usage" DROP CONSTRAINT IF EXISTS "sms_daily_usage_count_nonnegative";
ALTER TABLE "sms_daily_usage" ADD CONSTRAINT "sms_daily_usage_count_nonnegative" CHECK ("count" >= 0);
