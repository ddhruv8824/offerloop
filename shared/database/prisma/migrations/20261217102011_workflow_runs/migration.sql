-- CreateEnum
CREATE TYPE "run_status" AS ENUM ('running', 'waiting_approval', 'completed', 'failed', 'cancelled');

-- CreateEnum
CREATE TYPE "run_started_by" AS ENUM ('schedule', 'manual');

-- CreateTable
CREATE TABLE "workflow_runs" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "workflow_id" TEXT NOT NULL,
    "workflow_name" TEXT NOT NULL,
    "started_by" "run_started_by" NOT NULL,
    "scheduled_for" TIMESTAMPTZ(3),
    "status" "run_status" NOT NULL,
    "cursor" INTEGER NOT NULL,
    "restarts" INTEGER,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "finished_at" TIMESTAMPTZ(3),
    "job_url" TEXT,
    "error" TEXT,
    "steps" JSONB NOT NULL,
    "jobs" JSONB NOT NULL,
    "approved_job_ids" JSONB,
    "tracker_job_ids" JSONB,
    "tracker_applied" BOOLEAN,
    "tailored" JSONB,

    CONSTRAINT "workflow_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "workflow_runs_user_id_started_at_idx" ON "workflow_runs"("user_id", "started_at" DESC);

-- CreateIndex
CREATE INDEX "workflow_runs_user_id_workflow_id_status_idx" ON "workflow_runs"("user_id", "workflow_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "workflow_runs_user_id_workflow_id_scheduled_for_key" ON "workflow_runs"("user_id", "workflow_id", "scheduled_for");

-- Stuck-run checks read only the runs still marked running. (Hand-written: Prisma can't
-- express a partial index.)
CREATE INDEX "workflow_runs_running" ON "workflow_runs"("user_id") WHERE "status" = 'running';

-- AddForeignKey
-- NOT VALID: queue items copied in before this table existed may name runs not copied yet (or
-- trimmed long ago). They're left exactly as they are; every new or changed item is checked.
ALTER TABLE "apply_queue" ADD CONSTRAINT "apply_queue_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "workflow_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
