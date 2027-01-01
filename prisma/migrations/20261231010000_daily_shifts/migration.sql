BEGIN;

ALTER TABLE "Shift" ADD COLUMN "dayOff" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "Shift_technicianId_date_key" ON "Shift"("technicianId", "date");
DROP INDEX "Shift_technicianId_date_idx";

COMMIT;
