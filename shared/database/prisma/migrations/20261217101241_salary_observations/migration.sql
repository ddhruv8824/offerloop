-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "platform";

-- CreateTable
CREATE TABLE "platform"."salary_observations" (
    "job_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "company" TEXT NOT NULL,
    "location" TEXT NOT NULL,
    "min_lpa" DOUBLE PRECISION NOT NULL,
    "max_lpa" DOUBLE PRECISION NOT NULL,
    "min_experience" DOUBLE PRECISION,
    "max_experience" DOUBLE PRECISION,
    "source" TEXT NOT NULL,
    "seen_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "salary_observations_pkey" PRIMARY KEY ("job_id")
);

-- CreateIndex
CREATE INDEX "salary_observations_seen_at_idx" ON "platform"."salary_observations"("seen_at" DESC);
