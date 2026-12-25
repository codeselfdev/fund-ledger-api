-- Land development: profit distribution rounds paid to investors by what each invested,
-- and the link from a share sale to the buyer's member record in the linked fund project.

-- CreateTable
CREATE TABLE "land_profit_distributions" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "distributed_on" DATE NOT NULL,
    "total_amount" INTEGER NOT NULL,
    "account_id" TEXT NOT NULL,
    "note" TEXT,
    "request_key" TEXT,
    "created_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "land_profit_distributions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "land_profit_payouts" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "distribution_id" TEXT NOT NULL,
    "member_id" TEXT NOT NULL,
    "invested_amount" INTEGER NOT NULL,
    "share_basis_points" INTEGER NOT NULL,
    "amount" INTEGER NOT NULL,
    "transaction_id" TEXT,

    CONSTRAINT "land_profit_payouts_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "land_share_sales" ADD COLUMN "fund_member_id" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "land_profit_distributions_project_id_request_key_key" ON "land_profit_distributions"("project_id", "request_key");

-- CreateIndex
CREATE INDEX "land_profit_distributions_tenant_id_project_id_distributed_on_idx" ON "land_profit_distributions"("tenant_id", "project_id", "distributed_on");

-- CreateIndex
CREATE UNIQUE INDEX "land_profit_payouts_transaction_id_key" ON "land_profit_payouts"("transaction_id");

-- CreateIndex
CREATE INDEX "land_profit_payouts_distribution_id_idx" ON "land_profit_payouts"("distribution_id");

-- CreateIndex
CREATE INDEX "land_profit_payouts_tenant_id_project_id_member_id_idx" ON "land_profit_payouts"("tenant_id", "project_id", "member_id");

-- AddForeignKey
ALTER TABLE "land_profit_distributions" ADD CONSTRAINT "land_profit_distributions_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_profit_distributions" ADD CONSTRAINT "land_profit_distributions_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_profit_payouts" ADD CONSTRAINT "land_profit_payouts_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_profit_payouts" ADD CONSTRAINT "land_profit_payouts_distribution_id_fkey" FOREIGN KEY ("distribution_id") REFERENCES "land_profit_distributions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_profit_payouts" ADD CONSTRAINT "land_profit_payouts_member_id_fkey" FOREIGN KEY ("member_id") REFERENCES "members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_share_sales" ADD CONSTRAINT "land_share_sales_fund_member_id_fkey" FOREIGN KEY ("fund_member_id") REFERENCES "members"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Whole taka; a round's payouts are positive and a share is a share of 10,000 basis points.
ALTER TABLE "land_profit_distributions" ADD CONSTRAINT "land_profit_distributions_amount_check" CHECK ("total_amount" > 0);
ALTER TABLE "land_profit_payouts" ADD CONSTRAINT "land_profit_payouts_amount_check" CHECK ("amount" >= 0 AND "invested_amount" > 0 AND "share_basis_points" BETWEEN 0 AND 10000);
