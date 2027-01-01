BEGIN;

CREATE TABLE "_RequiredSkills" (
    "A" TEXT NOT NULL REFERENCES "Skill"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "B" TEXT NOT NULL REFERENCES "WorkOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "_RequiredSkills_AB_pkey" PRIMARY KEY ("A", "B")
);
CREATE INDEX "_RequiredSkills_B_index" ON "_RequiredSkills"("B");
INSERT INTO "_RequiredSkills" ("A", "B") SELECT "requiredSkillId", "id" FROM "WorkOrder";

ALTER TABLE "ScheduleAssignment"
    DROP CONSTRAINT "ScheduleAssignment_pkey",
    ADD CONSTRAINT "ScheduleAssignment_pkey" PRIMARY KEY ("workOrderId", "technicianId"),
    ADD COLUMN "actualStart" TIMESTAMPTZ(3),
    ADD COLUMN "actualEnd" TIMESTAMPTZ(3),
    ADD COLUMN "actualMinutes" INTEGER,
    ADD COLUMN "notes" TEXT;

UPDATE "ScheduleAssignment" AS a
SET "actualStart" = w."actualStart", "actualEnd" = w."actualEnd",
    "actualMinutes" = w."actualMinutes", "notes" = w."notes"
FROM "WorkOrder" AS w WHERE a."workOrderId" = w."id";

ALTER TABLE "WorkOrder"
    DROP COLUMN "requiredSkillId",
    DROP COLUMN "actualStart",
    DROP COLUMN "actualEnd",
    DROP COLUMN "actualMinutes",
    DROP COLUMN "notes";

COMMIT;
