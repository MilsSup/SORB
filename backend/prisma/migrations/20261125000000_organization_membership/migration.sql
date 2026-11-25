BEGIN;

CREATE TYPE "MembershipRole" AS ENUM ('OWNER', 'ADMIN', 'EMPLOYEE');
CREATE TYPE "JoinRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- The published GitHub tables use integer foreign keys. Keep them and add public UUIDs for the API.
ALTER TABLE users
    ADD COLUMN public_id UUID NOT NULL DEFAULT gen_random_uuid(),
    ADD COLUMN display_name TEXT,
    ADD COLUMN "emailVerifiedAt" TIMESTAMPTZ(3),
    ADD COLUMN "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ALTER COLUMN company_id DROP NOT NULL,
    ALTER COLUMN role_id DROP NOT NULL;
CREATE UNIQUE INDEX users_public_id_key ON users(public_id);
UPDATE users SET display_name = COALESCE(NULLIF(btrim(concat_ws(' ', first_name, last_name)), ''), email);
ALTER TABLE users ALTER COLUMN display_name SET NOT NULL;

ALTER TABLE company
    ADD COLUMN public_id UUID NOT NULL DEFAULT gen_random_uuid(),
    ADD COLUMN "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ADD COLUMN "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ALTER COLUMN inn_number DROP NOT NULL;
CREATE UNIQUE INDEX company_public_id_key ON company(public_id);
UPDATE company SET search = false WHERE search IS NULL;
ALTER TABLE company ALTER COLUMN search SET DEFAULT false, ALTER COLUMN search SET NOT NULL;

-- Avoid merging unrelated accounts or guessing who should control an existing company.
DO $$
BEGIN
    IF EXISTS (SELECT FROM "User" u JOIN users v ON lower(u.email) = lower(v.email)) THEN
        RAISE EXCEPTION 'Conflicting email in "User" and users. Reconcile account identities before migration.';
    END IF;
    IF EXISTS (
        SELECT FROM company c LEFT JOIN company_owner o ON o.company_id = c.id
        GROUP BY c.id HAVING count(o.id) <> 1
    ) THEN
        RAISE EXCEPTION 'Each existing company needs exactly one confirmed company_owner before migration.';
    END IF;
END $$;

-- Preserve credentials, UUIDs and timestamps from installations based on the initial migration.
-- The original "User" table remains intact. Its global role never grants access to a company.
INSERT INTO users (public_id, email, display_name, password_hash, created_at, "updatedAt")
SELECT id, email, name, "passwordHash", "createdAt", "updatedAt" FROM "User";

CREATE TABLE "Session" (
    "tokenHash" TEXT NOT NULL,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "Session_pkey" PRIMARY KEY ("tokenHash"),
    CONSTRAINT "Session_userId_fkey" FOREIGN KEY ("userId") REFERENCES users(public_id) ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "Membership" (
    "organizationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "role" "MembershipRole" NOT NULL DEFAULT 'EMPLOYEE',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Membership_pkey" PRIMARY KEY ("organizationId", "userId"),
    CONSTRAINT "Membership_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES company(public_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Membership_userId_fkey" FOREIGN KEY ("userId") REFERENCES users(public_id) ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "JoinRequest" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "status" "JoinRequestStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMPTZ(3),
    "decidedById" UUID,
    CONSTRAINT "JoinRequest_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "JoinRequest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES company(public_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "JoinRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES users(public_id) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "JoinRequest_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES users(public_id) ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "Invitation" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "acceptedAt" TIMESTAMPTZ(3),
    CONSTRAINT "Invitation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Invitation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES company(public_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "Invitation_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES users(public_id) ON DELETE RESTRICT ON UPDATE CASCADE
);

INSERT INTO "Membership" ("organizationId", "userId", "role")
SELECT c.public_id, u.public_id,
    CASE WHEN lower(btrim(r.name)) IN ('admin', 'administrator', 'администратор')
        THEN 'ADMIN'::"MembershipRole" ELSE 'EMPLOYEE'::"MembershipRole" END
FROM users u JOIN company c ON c.id = u.company_id LEFT JOIN role r ON r.id = u.role_id;

INSERT INTO "Membership" ("organizationId", "userId", "role")
SELECT c.public_id, u.public_id, 'OWNER'::"MembershipRole"
FROM company_owner o JOIN company c ON c.id = o.company_id JOIN users u ON u.id = o.user_id
ON CONFLICT ("organizationId", "userId") DO UPDATE SET role = 'OWNER';

ALTER TABLE booking
    ADD COLUMN "organizationId" UUID REFERENCES company(public_id) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD COLUMN "assignedUserId" UUID REFERENCES users(public_id) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD COLUMN "membershipCancelledAt" TIMESTAMPTZ(3);
UPDATE booking b SET "assignedUserId" = u.public_id, "organizationId" = c.public_id
FROM users u LEFT JOIN company c ON c.id = u.company_id WHERE u.id = b.user_id;
CREATE INDEX "booking_organizationId_assignedUserId_time_start_idx"
    ON booking("organizationId", "assignedUserId", time_start);

CREATE INDEX "Session_userId_idx" ON "Session"("userId");
CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");
CREATE INDEX "Membership_userId_idx" ON "Membership"("userId");
CREATE UNIQUE INDEX "Membership_one_owner_per_organization" ON "Membership"("organizationId") WHERE "role" = 'OWNER';
CREATE UNIQUE INDEX "JoinRequest_organizationId_userId_key" ON "JoinRequest"("organizationId", "userId");
CREATE INDEX "JoinRequest_organizationId_status_createdAt_idx" ON "JoinRequest"("organizationId", "status", "createdAt");
CREATE UNIQUE INDEX "Invitation_tokenHash_key" ON "Invitation"("tokenHash");
CREATE INDEX "Invitation_organizationId_email_idx" ON "Invitation"("organizationId", "email");

COMMIT;
