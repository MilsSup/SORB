BEGIN;

CREATE TYPE "EquipmentMobility" AS ENUM ('stationary', 'portable');
CREATE TYPE "SpecialistServiceMode" AS ENUM ('office', 'remote', 'hybrid');
CREATE TYPE "ResourceExceptionKind" AS ENUM ('holiday', 'maintenance', 'repair', 'absence');

ALTER TABLE "company"
    ADD COLUMN "hasCustomSchedule" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "approvalDeadlineHours" INTEGER NOT NULL DEFAULT 24,
    ADD COLUMN "revisionDeadlineHours" INTEGER NOT NULL DEFAULT 24;

ALTER TABLE "company"
    ADD CONSTRAINT "company_deadlines_positive"
    CHECK ("approvalDeadlineHours" >= 1 AND "revisionDeadlineHours" >= 1);

ALTER TABLE "groups"
    ADD COLUMN "organizationId" UUID REFERENCES "company"("public_id") ON DELETE CASCADE ON UPDATE CASCADE;

WITH group_orgs AS (
    SELECT rg.group_id, (array_agg(r."organizationId"))[1] AS organization_id
    FROM resource_group rg
    JOIN resource r ON r.id = rg.resource_id
    GROUP BY rg.group_id
    HAVING count(*) = count(r."organizationId") AND count(DISTINCT r."organizationId") = 1
)
UPDATE "groups" g
SET "organizationId" = o.organization_id
FROM group_orgs o
WHERE o.group_id = g.id;

CREATE INDEX "groups_organizationId_idx" ON "groups"("organizationId");
CREATE UNIQUE INDEX "groups_organization_name_key"
    ON "groups"("organizationId", lower("name"))
    WHERE "organizationId" IS NOT NULL;

ALTER TABLE "resource"
    ADD COLUMN "roomId" INTEGER REFERENCES "resource"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    ADD COLUMN "mobility" "EquipmentMobility",
    ADD COLUMN "serviceMode" "SpecialistServiceMode",
    ADD COLUMN "useOrganizationSchedule" BOOLEAN NOT NULL DEFAULT true;

CREATE INDEX "resource_roomId_idx" ON "resource"("roomId");

DELETE FROM "resource_owner" a
USING "resource_owner" b
WHERE a."id" > b."id"
  AND a."resource_id" = b."resource_id"
  AND a."user_id" = b."user_id";

CREATE UNIQUE INDEX "uq_resource_owner" ON "resource_owner"("resource_id", "user_id");

CREATE TABLE "ScheduleInterval" (
    "id" SERIAL NOT NULL,
    "organizationId" UUID NOT NULL,
    "resourceId" INTEGER,
    "dayOfWeek" INTEGER NOT NULL,
    "startMinute" INTEGER NOT NULL,
    "endMinute" INTEGER NOT NULL,
    CONSTRAINT "ScheduleInterval_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ScheduleInterval_organizationId_fkey"
        FOREIGN KEY ("organizationId") REFERENCES "company"("public_id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ScheduleInterval_resourceId_fkey"
        FOREIGN KEY ("resourceId") REFERENCES "resource"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ScheduleInterval_day_bounds" CHECK ("dayOfWeek" BETWEEN 0 AND 6),
    CONSTRAINT "ScheduleInterval_minute_bounds" CHECK ("startMinute" >= 0 AND "endMinute" <= 1440 AND "endMinute" > "startMinute")
);

CREATE INDEX "ScheduleInterval_organizationId_resourceId_dayOfWeek_idx"
    ON "ScheduleInterval"("organizationId", "resourceId", "dayOfWeek");

CREATE TABLE "ResourceException" (
    "id" SERIAL NOT NULL,
    "organizationId" UUID NOT NULL,
    "resourceId" INTEGER NOT NULL,
    "kind" "ResourceExceptionKind" NOT NULL DEFAULT 'maintenance',
    "reason" VARCHAR(500),
    "startAt" TIMESTAMPTZ(3) NOT NULL,
    "endAt" TIMESTAMPTZ(3) NOT NULL,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ResourceException_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ResourceException_organizationId_fkey"
        FOREIGN KEY ("organizationId") REFERENCES "company"("public_id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ResourceException_resourceId_fkey"
        FOREIGN KEY ("resourceId") REFERENCES "resource"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ResourceException_createdById_fkey"
        FOREIGN KEY ("createdById") REFERENCES "users"("public_id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ResourceException_positive_interval" CHECK ("endAt" > "startAt")
);

CREATE INDEX "ResourceException_organizationId_resourceId_startAt_endAt_idx"
    ON "ResourceException"("organizationId", "resourceId", "startAt", "endAt");

COMMIT;
