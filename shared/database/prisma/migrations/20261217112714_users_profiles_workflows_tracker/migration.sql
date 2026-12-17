-- CreateEnum
CREATE TYPE "user_role" AS ENUM ('admin', 'member');

-- CreateEnum
CREATE TYPE "application_status" AS ENUM ('saved', 'applied', 'in_review', 'assessment', 'interview', 'offer', 'rejected');

-- CreateEnum
CREATE TYPE "application_event_source" AS ENUM ('you', 'email', 'workflow', 'sample');

-- CreateEnum
CREATE TYPE "email_detection_state" AS ENUM ('checked', 'suggested', 'dismissed');

-- AlterTable
ALTER TABLE "workflow_runs" ALTER COLUMN "workflow_id" DROP NOT NULL;

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" "user_role" NOT NULL,
    "joined_at" TIMESTAMPTZ(3) NOT NULL,
    "invite" TEXT,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "career_profiles" (
    "user_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "headline" TEXT NOT NULL,
    "resume_file_name" TEXT,
    "target_role" TEXT NOT NULL,
    "experience_years" DOUBLE PRECISION NOT NULL,
    "locations" TEXT[],
    "min_salary_lpa" DOUBLE PRECISION,
    "current_ctc_lpa" DOUBLE PRECISION,
    "deal_breakers" TEXT[],
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "career_profiles_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "skills" (
    "id" SERIAL NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "skills_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_skills" (
    "user_id" TEXT NOT NULL,
    "skill_id" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "user_skills_pkey" PRIMARY KEY ("user_id","skill_id")
);

-- CreateTable
CREATE TABLE "user_settings" (
    "user_id" TEXT NOT NULL,
    "signal_phone" TEXT,
    "signal_key_box" TEXT,
    "signal_saved_at" TIMESTAMPTZ(3),
    "signal_last" JSONB,
    "ai_provider" TEXT,
    "ai_model" TEXT,
    "ai_key_box" TEXT,
    "ai_saved_at" TIMESTAMPTZ(3),
    "gmail_last_scan_at" TIMESTAMPTZ(3),
    "tracker_seeded" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "user_settings_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "workflows" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "trigger" JSONB NOT NULL,
    "steps" JSONB NOT NULL,
    "timezone" TEXT,
    "last_scheduled_for" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "workflows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workflow_seen_jobs" (
    "workflow_id" TEXT NOT NULL,
    "job_id" TEXT NOT NULL,
    "seen_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "workflow_seen_jobs_pkey" PRIMARY KEY ("workflow_id","job_id")
);

-- CreateTable
CREATE TABLE "applications" (
    "user_id" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "company" TEXT NOT NULL,
    "company_slug" TEXT,
    "job_id" TEXT,
    "url" TEXT,
    "source" TEXT,
    "status" "application_status" NOT NULL,
    "match_score" DOUBLE PRECISION,
    "resume_version" TEXT,
    "practice_score" DOUBLE PRECISION,
    "next_step" TEXT,
    "notes" TEXT,
    "sample" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "applications_pkey" PRIMARY KEY ("user_id","id")
);

-- CreateTable
CREATE TABLE "application_events" (
    "user_id" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "application_id" TEXT NOT NULL,
    "seq" BIGSERIAL NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "text" TEXT NOT NULL,
    "source" "application_event_source" NOT NULL,
    "from_status" "application_status",
    "to_status" "application_status",
    "evidence" TEXT,
    "message_id" TEXT,
    "undone" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "application_events_pkey" PRIMARY KEY ("user_id","id")
);

-- CreateTable
CREATE TABLE "email_detections" (
    "user_id" TEXT NOT NULL,
    "message_id" TEXT NOT NULL,
    "state" "email_detection_state" NOT NULL,
    "kind" TEXT,
    "confidence" TEXT,
    "sender" TEXT,
    "subject" TEXT,
    "sent_at" TEXT,
    "evidence" TEXT,
    "card_id" TEXT,
    "reason" TEXT,
    "seq" BIGSERIAL NOT NULL,
    "checked_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "email_detections_pkey" PRIMARY KEY ("user_id","message_id")
);

-- CreateIndex
CREATE INDEX "users_email_idx" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "skills_key_key" ON "skills"("key");

-- CreateIndex
CREATE INDEX "user_skills_skill_id_idx" ON "user_skills"("skill_id");

-- CreateIndex
CREATE INDEX "workflows_user_id_created_at_idx" ON "workflows"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "workflow_seen_jobs_workflow_id_seen_at_idx" ON "workflow_seen_jobs"("workflow_id", "seen_at" DESC);

-- CreateIndex
CREATE INDEX "applications_user_id_url_idx" ON "applications"("user_id", "url");

-- CreateIndex
CREATE UNIQUE INDEX "application_events_seq_key" ON "application_events"("seq");

-- CreateIndex
CREATE INDEX "application_events_user_id_application_id_idx" ON "application_events"("user_id", "application_id");

-- CreateIndex
CREATE UNIQUE INDEX "email_detections_seq_key" ON "email_detections"("seq");

-- CreateIndex
CREATE INDEX "email_detections_user_id_state_idx" ON "email_detections"("user_id", "state");

-- AddForeignKey
ALTER TABLE "apply_queue" ADD CONSTRAINT "apply_queue_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_workflow_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;

-- AddForeignKey
ALTER TABLE "career_profiles" ADD CONSTRAINT "career_profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_skills" ADD CONSTRAINT "user_skills_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_skills" ADD CONSTRAINT "user_skills_skill_id_fkey" FOREIGN KEY ("skill_id") REFERENCES "skills"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_seen_jobs" ADD CONSTRAINT "workflow_seen_jobs_workflow_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "applications" ADD CONSTRAINT "applications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "application_events" ADD CONSTRAINT "application_events_user_id_application_id_fkey" FOREIGN KEY ("user_id", "application_id") REFERENCES "applications"("user_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_detections" ADD CONSTRAINT "email_detections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── Written by hand (Prisma can't express these; its diff leaves them alone) ──

-- NOT VALID above: runs and queue items already in the tables belong to people (and workflows)
-- copied in from offerloop_kv when the server starts. New rows are checked now; the old ones
-- are checked (VALIDATE CONSTRAINT) by that copy once everything is in (see the platform's
-- data-migrations.ts).

-- A Signal or AI setting is all there or not at all.
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_signal_complete"
  CHECK (("signal_phone" IS NULL) = ("signal_key_box" IS NULL));
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_ai_complete"
  CHECK (("ai_provider" IS NULL) = ("ai_key_box" IS NULL));

-- Skill keys are lower case, so "React" and "react" can't be two skills.
ALTER TABLE "skills" ADD CONSTRAINT "skills_key_lower_case" CHECK ("key" = lower("key") AND "key" <> '');

-- Suggestions waiting for the person (the Tracker shows them on every load).
CREATE INDEX "email_detections_suggested" ON "email_detections"("user_id", "seq") WHERE "state" = 'suggested';
