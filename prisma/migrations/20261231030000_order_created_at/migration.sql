BEGIN;

-- Existing orders do not have a reliable creation timestamp. Leave those dates unknown.
ALTER TABLE "WorkOrder" ADD COLUMN "createdAt" TIMESTAMPTZ(3);
ALTER TABLE "WorkOrder" ALTER COLUMN "createdAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TYPE "Status" ADD VALUE 'REMOVED';

COMMIT;
