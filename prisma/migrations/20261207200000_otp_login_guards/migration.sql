-- Wrong one-time codes per login contact (mobile or email): 5 per day, and a lock after 10 in a row
-- that only support can clear. A correct code resets the in-a-row count.
CREATE TABLE "otp_login_guards" (
  "contact" TEXT NOT NULL,
  "day" DATE NOT NULL,
  "day_failures" INTEGER NOT NULL DEFAULT 0,
  "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
  "last_failed_at" TIMESTAMP(3),
  "locked_at" TIMESTAMP(3),
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "otp_login_guards_pkey" PRIMARY KEY ("contact"),
  CONSTRAINT "otp_login_guards_counts_nonnegative" CHECK ("day_failures" >= 0 AND "consecutive_failures" >= 0)
);
CREATE INDEX "otp_login_guards_locked_at_idx" ON "otp_login_guards"("locked_at");
