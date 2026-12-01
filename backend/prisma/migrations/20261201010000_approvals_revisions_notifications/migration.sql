BEGIN;

CREATE TYPE "ResourceApprovalStatus" AS ENUM ('pending', 'approved', 'rejected');
CREATE TYPE "NotificationType" AS ENUM (
    'join_request_created',
    'join_request_decided',
    'invitation_accepted',
    'booking_created',
    'booking_approval_needed',
    'booking_approved',
    'booking_resource_rejected',
    'booking_revision_required',
    'booking_updated',
    'booking_cancelled',
    'booking_expired'
);

ALTER TABLE "booking"
    ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN "needsRevision" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "approvalDeadlineAt" TIMESTAMPTZ(3),
    ADD COLUMN "revisionDeadlineAt" TIMESTAMPTZ(3),
    ADD COLUMN "targetBookingId" INTEGER REFERENCES "booking"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    ADD COLUMN "appliedAt" TIMESTAMPTZ(3);

CREATE INDEX "booking_targetBookingId_idx" ON "booking"("targetBookingId");
CREATE UNIQUE INDEX "booking_active_edit_target_key"
    ON "booking"("targetBookingId")
    WHERE "targetBookingId" IS NOT NULL AND "cancelledAt" IS NULL AND "membershipCancelledAt" IS NULL AND "appliedAt" IS NULL;

ALTER TABLE "booking_resource"
    ADD COLUMN "approvalStatus" "ResourceApprovalStatus" NOT NULL DEFAULT 'pending',
    ADD COLUMN "isAutomatic" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "decidedById" UUID REFERENCES "users"("public_id") ON DELETE SET NULL ON UPDATE CASCADE,
    ADD COLUMN "decidedAt" TIMESTAMPTZ(3),
    ADD COLUMN "decisionComment" VARCHAR(1000);

WITH latest_approve AS (
    SELECT DISTINCT ON ("booking_id") "booking_id", "is_aprove"
    FROM "booking_approve"
    ORDER BY "booking_id", "created_at" DESC, "id" DESC
)
UPDATE "booking_resource" br
SET "approvalStatus" = CASE
    WHEN la."is_aprove" = true THEN 'approved'::"ResourceApprovalStatus"
    WHEN la."is_aprove" = false THEN 'rejected'::"ResourceApprovalStatus"
    ELSE 'pending'::"ResourceApprovalStatus"
END
FROM latest_approve la
WHERE la."booking_id" = br."booking_id";

CREATE TABLE "BookingDecision" (
    "id" SERIAL NOT NULL,
    "bookingId" INTEGER NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "resourceId" INTEGER NOT NULL,
    "timeStart" TIMESTAMPTZ(6) NOT NULL,
    "timeEnd" TIMESTAMPTZ(6) NOT NULL,
    "decision" "ResourceApprovalStatus" NOT NULL,
    "isAutomatic" BOOLEAN NOT NULL DEFAULT false,
    "actorId" UUID,
    "comment" VARCHAR(1000),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BookingDecision_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BookingDecision_bookingId_fkey"
        FOREIGN KEY ("bookingId") REFERENCES "booking"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "BookingDecision_resourceId_fkey"
        FOREIGN KEY ("resourceId") REFERENCES "resource"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "BookingDecision_actorId_fkey"
        FOREIGN KEY ("actorId") REFERENCES "users"("public_id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX "BookingDecision_bookingId_createdAt_idx" ON "BookingDecision"("bookingId", "createdAt");
CREATE INDEX "BookingDecision_resourceId_createdAt_idx" ON "BookingDecision"("resourceId", "createdAt");

CREATE TABLE "Notification" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organizationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "type" "NotificationType" NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "body" VARCHAR(1000) NOT NULL,
    "bookingId" INTEGER,
    "readAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Notification_organizationId_fkey"
        FOREIGN KEY ("organizationId") REFERENCES "company"("public_id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Notification_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "users"("public_id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Notification_bookingId_fkey"
        FOREIGN KEY ("bookingId") REFERENCES "booking"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX "Notification_organizationId_userId_readAt_createdAt_idx"
    ON "Notification"("organizationId", "userId", "readAt", "createdAt");
CREATE INDEX "Notification_userId_readAt_createdAt_idx"
    ON "Notification"("userId", "readAt", "createdAt");

COMMIT;
