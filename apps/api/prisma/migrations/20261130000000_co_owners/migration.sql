-- Founder, 30 Nov 2026: a driver may have one co-owner, a joint owner and payer
-- who signs the agreement and is named on the ownership certificate. The
-- co-owner's KYC documents are kept with the driver's and verified the same way.

-- AlterTable
ALTER TABLE "drivers" ADD COLUMN     "co_owner_required" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "kyc_documents" ADD COLUMN     "co_owner_id" UUID;

-- AlterTable
ALTER TABLE "agreements" ADD COLUMN     "co_owner_id" UUID;

-- CreateTable
CREATE TABLE "co_owners" (
    "id" UUID NOT NULL,
    "driver_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "relation_to_driver" TEXT NOT NULL,
    "relative_relation" "RelativeRelation",
    "relative_name" TEXT,
    "phone" TEXT NOT NULL,
    "email" TEXT,
    "date_of_birth" DATE NOT NULL,
    "address_line" TEXT NOT NULL,
    "area" TEXT,
    "district" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'West Bengal',
    "pin_code" TEXT NOT NULL,
    "removed_at" TIMESTAMPTZ(3),
    "removed_by_id" UUID,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "co_owners_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "kyc_documents_co_owner_id_idx" ON "kyc_documents"("co_owner_id");

-- CreateIndex
CREATE INDEX "co_owners_driver_id_idx" ON "co_owners"("driver_id");

-- AddForeignKey
ALTER TABLE "kyc_documents" ADD CONSTRAINT "kyc_documents_co_owner_id_fkey" FOREIGN KEY ("co_owner_id") REFERENCES "co_owners"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "co_owners" ADD CONSTRAINT "co_owners_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "drivers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agreements" ADD CONSTRAINT "agreements_co_owner_id_fkey" FOREIGN KEY ("co_owner_id") REFERENCES "co_owners"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Only one current co-owner per driver; removed ones are kept.
CREATE UNIQUE INDEX "co_owners_one_current_per_driver" ON "co_owners"("driver_id") WHERE "removed_at" IS NULL;

-- A co-owner is never deleted (removed_at is set instead), so a document or
-- agreement can never lose its co-owner.
CREATE TRIGGER "co_owners_no_delete"
    BEFORE DELETE ON "co_owners"
    FOR EACH ROW EXECUTE FUNCTION "append_only_block_changes"();
