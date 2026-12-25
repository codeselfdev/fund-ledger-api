-- Land development: investors handing their stake to someone else (with a fee to the project),
-- units in each share category given out by a recorded lottery and handed over,
-- and when a share buyer was invited to sign in to the shareholders' project.

-- CreateEnum
CREATE TYPE "LandTransferStatus" AS ENUM ('requested', 'completed', 'rejected', 'cancelled');

-- CreateEnum
CREATE TYPE "LandTransferFeePayer" AS ENUM ('seller', 'buyer');

-- AlterTable
ALTER TABLE "land_share_sales" ADD COLUMN     "buyer_invited_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "land_stake_transfers" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "seller_member_id" TEXT NOT NULL,
    "buyer_member_id" TEXT,
    "shares" INTEGER NOT NULL,
    "invested_amount" INTEGER,
    "price" INTEGER,
    "fee_amount" INTEGER NOT NULL DEFAULT 0,
    "fee_paid_by" "LandTransferFeePayer",
    "fee_account_id" TEXT,
    "fee_transaction_id" TEXT,
    "status" "LandTransferStatus" NOT NULL DEFAULT 'requested',
    "note" TEXT,
    "decision_note" TEXT,
    "requested_by_id" TEXT NOT NULL,
    "decided_by_id" TEXT,
    "transferred_on" DATE,
    "request_key" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

CONSTRAINT "land_stake_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "land_units" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "category_id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "floor" TEXT,
    "size_sqft" INTEGER,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "sale_id" TEXT,
    "draw_id" TEXT,
    "allocated_at" TIMESTAMP(3),
    "handed_over_on" DATE,
    "handover_note" TEXT,
    "created_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

CONSTRAINT "land_units_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "land_allocation_draws" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "category_id" TEXT NOT NULL,
    "seed" TEXT NOT NULL,
    "entries" JSONB NOT NULL,
    "results" JSONB NOT NULL,
    "drawn_by_id" TEXT NOT NULL,
    "undone_at" TIMESTAMP(3),
    "undone_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

CONSTRAINT "land_allocation_draws_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "land_stake_transfers_fee_transaction_id_key" ON "land_stake_transfers"("fee_transaction_id");

-- CreateIndex
CREATE INDEX "land_stake_transfers_tenant_id_project_id_status_idx" ON "land_stake_transfers"("tenant_id", "project_id", "status");

-- CreateIndex
CREATE INDEX "land_stake_transfers_seller_member_id_idx" ON "land_stake_transfers"("seller_member_id");

-- CreateIndex
CREATE INDEX "land_stake_transfers_buyer_member_id_idx" ON "land_stake_transfers"("buyer_member_id");

-- CreateIndex
CREATE UNIQUE INDEX "land_stake_transfers_project_id_request_key_key" ON "land_stake_transfers"("project_id", "request_key");

-- CreateIndex
CREATE INDEX "land_units_tenant_id_project_id_category_id_idx" ON "land_units"("tenant_id", "project_id", "category_id");

-- CreateIndex
CREATE INDEX "land_units_sale_id_idx" ON "land_units"("sale_id");

-- CreateIndex
CREATE UNIQUE INDEX "land_units_project_id_label_key" ON "land_units"("project_id", "label");

-- CreateIndex
CREATE INDEX "land_allocation_draws_tenant_id_project_id_category_id_idx" ON "land_allocation_draws"("tenant_id", "project_id", "category_id");

-- AddForeignKey
ALTER TABLE "land_stake_transfers" ADD CONSTRAINT "land_stake_transfers_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_stake_transfers" ADD CONSTRAINT "land_stake_transfers_seller_member_id_fkey" FOREIGN KEY ("seller_member_id") REFERENCES "members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_stake_transfers" ADD CONSTRAINT "land_stake_transfers_buyer_member_id_fkey" FOREIGN KEY ("buyer_member_id") REFERENCES "members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_stake_transfers" ADD CONSTRAINT "land_stake_transfers_fee_account_id_fkey" FOREIGN KEY ("fee_account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_units" ADD CONSTRAINT "land_units_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_units" ADD CONSTRAINT "land_units_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "land_share_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_units" ADD CONSTRAINT "land_units_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "land_share_sales"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_units" ADD CONSTRAINT "land_units_draw_id_fkey" FOREIGN KEY ("draw_id") REFERENCES "land_allocation_draws"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_allocation_draws" ADD CONSTRAINT "land_allocation_draws_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_allocation_draws" ADD CONSTRAINT "land_allocation_draws_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "land_share_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Amounts and counts can't go negative; a transfer moves at least one share.
ALTER TABLE "land_stake_transfers" ADD CONSTRAINT "land_stake_transfers_amounts_check" CHECK ("shares" > 0 AND ("invested_amount" IS NULL OR "invested_amount" >= 0) AND ("price" IS NULL OR "price" >= 0) AND "fee_amount" >= 0);
ALTER TABLE "land_units" ADD CONSTRAINT "land_units_size_check" CHECK ("size_sqft" IS NULL OR "size_sqft" > 0);
