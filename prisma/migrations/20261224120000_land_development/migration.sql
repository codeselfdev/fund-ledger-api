-- CreateEnum
CREATE TYPE "LandStageStatus" AS ENUM ('not_started', 'in_progress', 'done', 'skipped');

-- CreateEnum
CREATE TYPE "LandEntryType" AS ENUM ('expense', 'income', 'schedule', 'deposit');

-- CreateEnum
CREATE TYPE "LandLinkPurpose" AS ENUM ('general', 'land_price', 'share_sale', 'contribution');

-- CreateEnum
CREATE TYPE "LandSplitMethod" AS ENUM ('custom', 'ownership', 'equal');

-- CreateEnum
CREATE TYPE "LandSaleStatus" AS ENUM ('active', 'cancelled');

-- CreateEnum
CREATE TYPE "LandDocumentCategory" AS ENUM ('deed', 'sale_agreement', 'mutation_khatian', 'survey_map', 'soil_test', 'concept_plan', 'architectural_drawing', 'structural_drawing', 'rajuk_approval', 'legal', 'receipt', 'share_certificate', 'other');

-- AlterEnum
ALTER TYPE "ProjectType" ADD VALUE 'land_development';

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "land_settings" JSONB;

-- CreateTable
CREATE TABLE "land_stages" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "sort_order" INTEGER NOT NULL,
    "status" "LandStageStatus" NOT NULL DEFAULT 'not_started',
    "budget" INTEGER NOT NULL DEFAULT 0,
    "notes" TEXT,
    "started_on" DATE,
    "completed_on" DATE,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "land_stages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "land_links" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "entry_type" "LandEntryType" NOT NULL,
    "entry_id" TEXT NOT NULL,
    "stage_id" TEXT,
    "purpose" "LandLinkPurpose" NOT NULL DEFAULT 'general',
    "sale_id" TEXT,
    "split_method" "LandSplitMethod",
    "created_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "land_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "land_share_sales" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "buyer_name" TEXT NOT NULL,
    "buyer_mobile" TEXT,
    "shares" INTEGER NOT NULL,
    "price_per_share" INTEGER NOT NULL,
    "total_amount" INTEGER NOT NULL,
    "sale_date" DATE NOT NULL,
    "status" "LandSaleStatus" NOT NULL DEFAULT 'active',
    "note" TEXT,
    "created_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "land_share_sales_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "land_documents" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "file_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "category" "LandDocumentCategory" NOT NULL DEFAULT 'other',
    "stage_id" TEXT,
    "entry_type" "LandEntryType",
    "entry_id" TEXT,
    "document_date" DATE,
    "note" TEXT,
    "uploaded_by_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "land_documents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "land_stages_tenant_id_project_id_idx" ON "land_stages"("tenant_id", "project_id");

-- CreateIndex
CREATE UNIQUE INDEX "land_stages_project_id_key_key" ON "land_stages"("project_id", "key");

-- CreateIndex
CREATE INDEX "land_links_tenant_id_project_id_purpose_idx" ON "land_links"("tenant_id", "project_id", "purpose");

-- CreateIndex
CREATE INDEX "land_links_tenant_id_project_id_stage_id_idx" ON "land_links"("tenant_id", "project_id", "stage_id");

-- CreateIndex
CREATE UNIQUE INDEX "land_links_project_id_entry_type_entry_id_key" ON "land_links"("project_id", "entry_type", "entry_id");

-- CreateIndex
CREATE INDEX "land_share_sales_tenant_id_project_id_status_idx" ON "land_share_sales"("tenant_id", "project_id", "status");

-- CreateIndex
CREATE INDEX "land_documents_tenant_id_project_id_deleted_at_idx" ON "land_documents"("tenant_id", "project_id", "deleted_at");

-- CreateIndex
CREATE INDEX "land_documents_project_id_entry_type_entry_id_idx" ON "land_documents"("project_id", "entry_type", "entry_id");

-- AddForeignKey
ALTER TABLE "land_stages" ADD CONSTRAINT "land_stages_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_links" ADD CONSTRAINT "land_links_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_links" ADD CONSTRAINT "land_links_stage_id_fkey" FOREIGN KEY ("stage_id") REFERENCES "land_stages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_links" ADD CONSTRAINT "land_links_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "land_share_sales"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_share_sales" ADD CONSTRAINT "land_share_sales_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_documents" ADD CONSTRAINT "land_documents_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "land_documents" ADD CONSTRAINT "land_documents_stage_id_fkey" FOREIGN KEY ("stage_id") REFERENCES "land_stages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Guard money and share values written outside the API.
ALTER TABLE "land_stages" ADD CONSTRAINT "land_stages_budget_check" CHECK ("budget" >= 0);
ALTER TABLE "land_share_sales" ADD CONSTRAINT "land_share_sales_amount_check" CHECK ("shares" > 0 AND "price_per_share" > 0 AND "total_amount" = "shares" * "price_per_share");
