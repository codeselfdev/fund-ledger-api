-- Land share sales: categories with their own count and asking price, buyer details,
-- a payment plan per buyer and documents filed under a buyer.

-- CreateTable
CREATE TABLE "land_share_categories" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "shares_for_sale" INTEGER NOT NULL,
    "asking_price" INTEGER NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "land_share_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "land_sale_installments" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "sale_id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "due_date" DATE NOT NULL,
    "sort_order" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "land_sale_installments_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "land_share_sales" ADD COLUMN "buyer_email" TEXT,
ADD COLUMN "buyer_address" TEXT,
ADD COLUMN "category_id" TEXT;

-- AlterTable
ALTER TABLE "land_documents" ADD COLUMN "sale_id" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "land_share_categories_project_id_name_key" ON "land_share_categories"("project_id", "name");

-- CreateIndex
CREATE INDEX "land_share_categories_tenant_id_project_id_is_active_idx" ON "land_share_categories"("tenant_id", "project_id", "is_active");

-- CreateIndex
CREATE INDEX "land_sale_installments_tenant_id_project_id_due_date_idx" ON "land_sale_installments"("tenant_id", "project_id", "due_date");

-- CreateIndex
CREATE INDEX "land_sale_installments_sale_id_sort_order_idx" ON "land_sale_installments"("sale_id", "sort_order");

-- CreateIndex
CREATE INDEX "land_share_sales_category_id_idx" ON "land_share_sales"("category_id");

-- CreateIndex
CREATE INDEX "land_documents_sale_id_idx" ON "land_documents"("sale_id");

-- AddForeignKey
ALTER TABLE "land_share_categories" ADD CONSTRAINT "land_share_categories_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_sale_installments" ADD CONSTRAINT "land_sale_installments_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_sale_installments" ADD CONSTRAINT "land_sale_installments_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "land_share_sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_share_sales" ADD CONSTRAINT "land_share_sales_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "land_share_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_documents" ADD CONSTRAINT "land_documents_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "land_share_sales"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Money is whole taka; counts and amounts stay positive.
ALTER TABLE "land_share_categories" ADD CONSTRAINT "land_share_categories_amount_check" CHECK ("shares_for_sale" > 0 AND "asking_price" > 0);
ALTER TABLE "land_sale_installments" ADD CONSTRAINT "land_sale_installments_amount_check" CHECK ("amount" > 0);
