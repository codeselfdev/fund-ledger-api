-- Shareholders in fund projects selling some or all of their shares to another member or a new person.

-- CreateEnum
CREATE TYPE "ShareTransferStatus" AS ENUM ('requested', 'completed', 'rejected', 'cancelled');

-- CreateEnum
CREATE TYPE "ShareTransferDues" AS ENUM ('seller', 'buyer');

-- CreateEnum
CREATE TYPE "ShareTransferFeePayer" AS ENUM ('seller', 'buyer');

-- CreateTable
CREATE TABLE "share_transfers" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "status" "ShareTransferStatus" NOT NULL DEFAULT 'requested',
    "seller_member_id" TEXT NOT NULL,
    "buyer_member_id" TEXT,
    "shares" INTEGER NOT NULL,
    "price" INTEGER,
    "dues_to" "ShareTransferDues" NOT NULL DEFAULT 'seller',
    "moved_due" INTEGER NOT NULL DEFAULT 0,
    "fee_amount" INTEGER NOT NULL DEFAULT 0,
    "fee_paid_by" "ShareTransferFeePayer",
    "fee_account_id" TEXT,
    "fee_transaction_id" TEXT,
    "past_record" BOOLEAN NOT NULL DEFAULT false,
    "note" TEXT,
    "decision_note" TEXT,
    "requested_by_id" TEXT,
    "decided_by_id" TEXT,
    "transferred_on" DATE,
    "request_key" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

CONSTRAINT "share_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "share_transfers_request_key_key" ON "share_transfers"("request_key");

-- CreateIndex
CREATE INDEX "share_transfers_tenant_id_project_id_status_idx" ON "share_transfers"("tenant_id", "project_id", "status");

-- CreateIndex
CREATE INDEX "share_transfers_seller_member_id_idx" ON "share_transfers"("seller_member_id");

-- CreateIndex
CREATE INDEX "share_transfers_buyer_member_id_idx" ON "share_transfers"("buyer_member_id");

-- AddForeignKey
ALTER TABLE "share_transfers" ADD CONSTRAINT "share_transfers_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "share_transfers" ADD CONSTRAINT "share_transfers_seller_member_id_fkey" FOREIGN KEY ("seller_member_id") REFERENCES "members"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "share_transfers" ADD CONSTRAINT "share_transfers_buyer_member_id_fkey" FOREIGN KEY ("buyer_member_id") REFERENCES "members"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "share_transfers" ADD CONSTRAINT "share_transfers_fee_account_id_fkey" FOREIGN KEY ("fee_account_id") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A transfer moves at least one share and money amounts are never negative.
ALTER TABLE "share_transfers" ADD CONSTRAINT "share_transfers_amounts_check" CHECK ("shares" > 0 AND "moved_due" >= 0 AND "fee_amount" >= 0 AND ("price" IS NULL OR "price" >= 0));
