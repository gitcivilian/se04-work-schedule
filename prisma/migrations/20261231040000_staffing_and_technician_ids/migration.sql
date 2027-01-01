ALTER TABLE "WorkOrder" ADD COLUMN "skillCounts" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "Technician" ADD COLUMN "publicId" TEXT;

CREATE TABLE "TechnicianIdCounter" (
  "year" INTEGER PRIMARY KEY,
  "lastNumber" INTEGER NOT NULL
);

CREATE FUNCTION next_technician_public_id(technician_name TEXT) RETURNS TEXT
LANGUAGE plpgsql AS $$
DECLARE
  issued_year INTEGER := EXTRACT(YEAR FROM CURRENT_TIMESTAMP AT TIME ZONE 'UTC');
  serial_number INTEGER;
  prefix TEXT := rpad(left(regexp_replace(upper(normalize(technician_name, NFKD)), '[^A-Z]', '', 'g'), 2), 2, 'X');
BEGIN
  INSERT INTO "TechnicianIdCounter" ("year", "lastNumber") VALUES (issued_year, 1)
  ON CONFLICT ("year") DO UPDATE SET "lastNumber" = "TechnicianIdCounter"."lastNumber" + 1
  RETURNING "lastNumber" INTO serial_number;
  RETURN prefix || '-' || issued_year || '-' || lpad(serial_number::text, greatest(3, length(serial_number::text)), '0');
END;
$$;

DO $$
DECLARE tech RECORD;
BEGIN
  FOR tech IN SELECT "id", "name" FROM "Technician" ORDER BY "id" LOOP
    UPDATE "Technician" SET "publicId" = next_technician_public_id(tech."name") WHERE "id" = tech."id";
  END LOOP;
END;
$$;

CREATE FUNCTION set_technician_public_id() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."publicId" IS NULL THEN
    NEW."publicId" := next_technician_public_id(NEW."name");
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Technician_publicId_insert" BEFORE INSERT ON "Technician" FOR EACH ROW EXECUTE FUNCTION set_technician_public_id();
ALTER TABLE "Technician" ALTER COLUMN "publicId" SET NOT NULL;
CREATE UNIQUE INDEX "Technician_publicId_key" ON "Technician"("publicId");
