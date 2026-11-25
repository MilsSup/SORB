-- Baseline of the twelve domain tables from GitHub commit bb27347.
BEGIN;

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "booking" (
    "id" SERIAL NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "time_start" TIMESTAMPTZ(6) NOT NULL,
    "time_end" TIMESTAMPTZ(6) NOT NULL,
    "group_id" INTEGER NOT NULL,
    "description" TEXT,
    "user_id" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pk_booking" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "booking_approve" (
    "id" SERIAL NOT NULL,
    "is_aprove" BOOLEAN,
    "booking_id" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pk_booking_approve" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "booking_resource" (
    "id" SERIAL NOT NULL,
    "resource_id" INTEGER NOT NULL,
    "booking_id" INTEGER NOT NULL,

    CONSTRAINT "pk_booking_resource" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "company" (
    "id" SERIAL NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "inn_number" VARCHAR(12) NOT NULL,
    "city" VARCHAR(100),
    "timezone" VARCHAR(50) NOT NULL,
    "description" TEXT,
    "search" BOOLEAN,

    CONSTRAINT "pk_company" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "company_owner" (
    "id" SERIAL NOT NULL,
    "company_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,

    CONSTRAINT "pk_company_owner" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "groups" (
    "id" SERIAL NOT NULL,
    "name" VARCHAR(50) NOT NULL,

    CONSTRAINT "pk_group" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "resource" (
    "id" SERIAL NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "location" VARCHAR(255),
    "description" TEXT,
    "characteristic" TEXT,
    "resource_type_id" INTEGER,

    CONSTRAINT "pk_resource" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "resource_group" (
    "id" SERIAL NOT NULL,
    "group_id" INTEGER NOT NULL,
    "resource_id" INTEGER NOT NULL,

    CONSTRAINT "pk_resource_group" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "resource_owner" (
    "id" SERIAL NOT NULL,
    "resource_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,

    CONSTRAINT "pk_resource_owner" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "resource_type" (
    "id" SERIAL NOT NULL,
    "name" VARCHAR(100) NOT NULL,

    CONSTRAINT "pk_resource_type" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "role" (
    "id" SERIAL NOT NULL,
    "name" VARCHAR(50) NOT NULL,

    CONSTRAINT "pk_role" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" SERIAL NOT NULL,
    "email" VARCHAR(255) NOT NULL,
    "password_hash" VARCHAR(255) NOT NULL,
    "first_name" VARCHAR(255),
    "last_name" VARCHAR(255),
    "role_id" INTEGER NOT NULL,
    "company_id" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pk_user" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "uq_company_name" ON "company"("name");

-- CreateIndex
CREATE UNIQUE INDEX "uq_company_inn" ON "company"("inn_number");

-- CreateIndex
CREATE UNIQUE INDEX "uq_company_owner" ON "company_owner"("company_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_resource_group" ON "resource_group"("group_id", "resource_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_resource_type_name" ON "resource_type"("name");

-- CreateIndex
CREATE UNIQUE INDEX "uq_user_email" ON "users"("email");

-- AddForeignKey
ALTER TABLE "booking" ADD CONSTRAINT "fk_booking_group" FOREIGN KEY ("group_id") REFERENCES "groups"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "booking" ADD CONSTRAINT "fk_booking_user" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "booking_approve" ADD CONSTRAINT "fk_booking_approve_booking" FOREIGN KEY ("booking_id") REFERENCES "booking"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "booking_resource" ADD CONSTRAINT "fk_booking_booking_id" FOREIGN KEY ("booking_id") REFERENCES "booking"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "booking_resource" ADD CONSTRAINT "fk_booking_resource_id" FOREIGN KEY ("resource_id") REFERENCES "resource"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "company_owner" ADD CONSTRAINT "fk_company_owner_company" FOREIGN KEY ("company_id") REFERENCES "company"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "company_owner" ADD CONSTRAINT "fk_company_owner_user" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "resource" ADD CONSTRAINT "fk_resource_type" FOREIGN KEY ("resource_type_id") REFERENCES "resource_type"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "resource_group" ADD CONSTRAINT "fk_res_group_group" FOREIGN KEY ("group_id") REFERENCES "groups"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "resource_group" ADD CONSTRAINT "fk_res_group_resource" FOREIGN KEY ("resource_id") REFERENCES "resource"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "resource_owner" ADD CONSTRAINT "fk_res_owner_resource" FOREIGN KEY ("resource_id") REFERENCES "resource"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "resource_owner" ADD CONSTRAINT "fk_res_owner_user" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "fk_user_company" FOREIGN KEY ("company_id") REFERENCES "company"("id") ON DELETE SET NULL ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "fk_user_role" FOREIGN KEY ("role_id") REFERENCES "role"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- The source schema flags a booking CHECK without including its expression.
-- For new databases require a positive booking interval.
ALTER TABLE "booking" ADD CONSTRAINT "booking_positive_interval" CHECK ("time_end" > "time_start");

COMMIT;
