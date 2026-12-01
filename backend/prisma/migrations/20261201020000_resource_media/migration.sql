BEGIN;

CREATE TABLE "ResourceMedia" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organizationId" UUID NOT NULL,
    "resourceId" INTEGER NOT NULL,
    "fileName" VARCHAR(255) NOT NULL,
    "mimeType" VARCHAR(64) NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "storageKey" VARCHAR(255) NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ResourceMedia_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ResourceMedia_storageKey_key" UNIQUE ("storageKey"),
    CONSTRAINT "ResourceMedia_organizationId_fkey"
        FOREIGN KEY ("organizationId") REFERENCES "company"("public_id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ResourceMedia_resourceId_fkey"
        FOREIGN KEY ("resourceId") REFERENCES "resource"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ResourceMedia_createdById_fkey"
        FOREIGN KEY ("createdById") REFERENCES "users"("public_id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX "ResourceMedia_organizationId_resourceId_sortOrder_createdAt_idx"
    ON "ResourceMedia"("organizationId", "resourceId", "sortOrder", "createdAt");

COMMIT;
