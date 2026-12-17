-- CreateEnum
CREATE TYPE "apply_status" AS ENUM ('queued', 'in_progress', 'applied', 'already_applied', 'needs_input', 'skipped', 'failed', 'removed');

-- CreateTable
CREATE TABLE "apply_queue" (
    "id" TEXT NOT NULL,
    "seq" BIGSERIAL NOT NULL,
    "user_id" TEXT NOT NULL,
    "run_id" TEXT,
    "job_id" TEXT NOT NULL,
    "hirist_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "company" TEXT NOT NULL,
    "location" TEXT,
    "url" TEXT NOT NULL,
    "workflow_name" TEXT NOT NULL,
    "status" "apply_status" NOT NULL,
    "message" TEXT,
    "resume_version_id" TEXT,
    "tracker_synced" BOOLEAN,
    "queued_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "claimed_at" TIMESTAMPTZ(3),

    CONSTRAINT "apply_queue_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "apply_queue_seq_key" ON "apply_queue"("seq");

-- CreateIndex
CREATE INDEX "apply_queue_user_id_status_queued_at_idx" ON "apply_queue"("user_id", "status", "queued_at");

-- CreateIndex
CREATE INDEX "apply_queue_user_id_claimed_at_idx" ON "apply_queue"("user_id", "claimed_at");

-- CreateIndex
CREATE INDEX "apply_queue_user_id_updated_at_idx" ON "apply_queue"("user_id", "updated_at" DESC);

-- One active-or-done item per Hirist job per user; a failed or removed one may be queued again.
-- (Prisma can't express a partial unique index, so it's written here by hand.)
CREATE UNIQUE INDEX "apply_queue_one_per_hirist_job" ON "platform"."apply_queue"("user_id", "hirist_id")
  WHERE "status" NOT IN ('failed', 'removed');
