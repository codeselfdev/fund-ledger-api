-- Land development: investors taking shares in their own name at no cost (asked for, then approved),
-- and dated price rises per share category.

-- AlterEnum
ALTER TYPE "LandSaleStatus" ADD VALUE 'requested';

-- AlterTable
ALTER TABLE "land_share_categories" ADD COLUMN "price_steps" JSONB NOT NULL DEFAULT '[]';

-- AlterTable
ALTER TABLE "land_share_sales" ADD COLUMN "investor_member_id" TEXT;

-- CreateIndex
CREATE INDEX "land_share_sales_investor_member_id_idx" ON "land_share_sales"("investor_member_id");

-- AddForeignKey
ALTER TABLE "land_share_sales" ADD CONSTRAINT "land_share_sales_investor_member_id_fkey" FOREIGN KEY ("investor_member_id") REFERENCES "members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A free share has no price; any other sale has one. Replaces the check that every sale has a price.
ALTER TABLE "land_share_sales" DROP CONSTRAINT "land_share_sales_amount_check";
ALTER TABLE "land_share_sales" ADD CONSTRAINT "land_share_sales_amount_check" CHECK (
  "shares" > 0 AND "total_amount" = "shares" * "price_per_share"
  AND (("investor_member_id" IS NULL AND "price_per_share" > 0) OR ("investor_member_id" IS NOT NULL AND "price_per_share" = 0))
);
