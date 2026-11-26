BEGIN;

CREATE TYPE "ResourceCategory" AS ENUM ('room', 'equipment', 'specialist', 'zone');
ALTER TABLE resource
    ADD COLUMN "organizationId" UUID REFERENCES company(public_id) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD COLUMN category "ResourceCategory" NOT NULL DEFAULT 'equipment',
    ADD COLUMN "requiresApproval" BOOLEAN NOT NULL DEFAULT false;

-- Only assign an existing resource if all known booking and owner links identify one organization.
WITH associations AS (
    SELECT br.resource_id, b."organizationId" AS organization_id
    FROM booking_resource br JOIN booking b ON b.id = br.booking_id
    UNION ALL
    SELECT ro.resource_id, c.public_id
    FROM resource_owner ro JOIN users u ON u.id = ro.user_id LEFT JOIN company c ON c.id = u.company_id
), unambiguous AS (
    SELECT resource_id, (array_agg(organization_id))[1] AS organization_id
    FROM associations GROUP BY resource_id
    HAVING count(*) = count(organization_id) AND count(DISTINCT organization_id) = 1
)
UPDATE resource r SET "organizationId" = a.organization_id FROM unambiguous a WHERE a.resource_id = r.id;
CREATE INDEX "resource_organizationId_idx" ON resource("organizationId");
CREATE INDEX "booking_resource_resource_id_booking_id_idx" ON booking_resource(resource_id, booking_id);

ALTER TABLE booking
    ALTER COLUMN group_id DROP NOT NULL,
    ADD COLUMN "requestId" UUID,
    ADD COLUMN "cancelledAt" TIMESTAMPTZ(3),
    ADD COLUMN "cancelledById" UUID REFERENCES users(public_id) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD COLUMN "cancellationReason" TEXT;
CREATE UNIQUE INDEX "booking_requestId_key" ON booking("requestId");

COMMIT;
