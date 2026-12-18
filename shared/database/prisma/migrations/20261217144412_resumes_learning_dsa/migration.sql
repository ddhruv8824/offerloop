-- CreateEnum
CREATE TYPE "resume_ai_run_kind" AS ENUM ('tailor', 'chat');

-- CreateEnum
CREATE TYPE "learn_status" AS ENUM ('new', 'learning', 'known');

-- CreateEnum
CREATE TYPE "dsa_status" AS ENUM ('solved', 'revisit');

-- CreateTable
CREATE TABLE "resume_workspaces" (
    "user_id" TEXT NOT NULL,
    "resume" JSONB,
    "master_profile" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "resume_workspaces_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "resume_versions" (
    "user_id" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "company" TEXT,
    "role_title" TEXT,
    "jd_hash" TEXT,
    "origin" TEXT,
    "job_url" TEXT,
    "run_id" TEXT,
    "content" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "resume_versions_pkey" PRIMARY KEY ("user_id","id")
);

-- CreateTable
CREATE TABLE "resume_ai_runs" (
    "user_id" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "kind" "resume_ai_run_kind" NOT NULL,
    "message" TEXT,
    "reply" TEXT,
    "steps" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "resume_ai_runs_pkey" PRIMARY KEY ("user_id","id")
);

-- CreateTable
CREATE TABLE "learning_items" (
    "user_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "skill" TEXT NOT NULL,
    "status" "learn_status" NOT NULL,
    "jobs" JSONB NOT NULL DEFAULT '[]',
    "study_notes" JSONB,
    "notes_at" TIMESTAMPTZ(3),
    "first_seen_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "learning_items_pkey" PRIMARY KEY ("user_id","key")
);

-- CreateTable
CREATE TABLE "dsa_progress" (
    "user_id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "status" "dsa_status",
    "saved_at" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "dsa_progress_pkey" PRIMARY KEY ("user_id","slug")
);

-- CreateIndex
CREATE INDEX "resume_versions_user_id_updated_at_idx" ON "resume_versions"("user_id", "updated_at" DESC);

-- CreateIndex
CREATE INDEX "resume_ai_runs_user_id_kind_id_idx" ON "resume_ai_runs"("user_id", "kind", "id" DESC);

-- AddForeignKey
ALTER TABLE "resume_workspaces" ADD CONSTRAINT "resume_workspaces_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "resume_versions" ADD CONSTRAINT "resume_versions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "resume_ai_runs" ADD CONSTRAINT "resume_ai_runs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "learning_items" ADD CONSTRAINT "learning_items_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dsa_progress" ADD CONSTRAINT "dsa_progress_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Hand-written (Prisma's schema can't say these):

-- A DSA row exists only while the question is marked or on their list.
ALTER TABLE "dsa_progress" ADD CONSTRAINT "dsa_progress_marked_or_saved" CHECK ("status" IS NOT NULL OR "saved_at" IS NOT NULL);

-- A chat turn has what was asked and the reply; a tailoring run has neither.
ALTER TABLE "resume_ai_runs" ADD CONSTRAINT "resume_ai_runs_chat_has_text"
  CHECK (("kind" = 'chat') = ("message" IS NOT NULL AND "reply" IS NOT NULL));

-- Study notes and the time they were written go together.
ALTER TABLE "learning_items" ADD CONSTRAINT "learning_items_notes_dated"
  CHECK ("study_notes" IS NULL OR "notes_at" IS NOT NULL);

-- JSON shapes the code relies on.
ALTER TABLE "learning_items" ADD CONSTRAINT "learning_items_jobs_array" CHECK (jsonb_typeof("jobs") = 'array');
ALTER TABLE "resume_ai_runs" ADD CONSTRAINT "resume_ai_runs_steps_array" CHECK (jsonb_typeof("steps") = 'array');
ALTER TABLE "resume_versions" ADD CONSTRAINT "resume_versions_content_object" CHECK (jsonb_typeof("content") = 'object');
