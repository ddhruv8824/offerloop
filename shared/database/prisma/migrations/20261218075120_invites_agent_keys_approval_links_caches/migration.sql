-- CreateEnum
CREATE TYPE "approval_action" AS ENUM ('approve', 'skip');

-- CreateTable
CREATE TABLE "invite_codes" (
    "code" TEXT NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "max_uses" INTEGER NOT NULL DEFAULT 0,
    "uses" INTEGER NOT NULL DEFAULT 0,
    "disabled" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invite_codes_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "pending_signups" (
    "email_hash" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pending_signups_pkey" PRIMARY KEY ("email_hash")
);

-- CreateTable
CREATE TABLE "agent_keys" (
    "user_id" TEXT NOT NULL,
    "key_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "last_seen_at" TIMESTAMPTZ(3),
    "problem" TEXT,
    "problem_at" TIMESTAMPTZ(3),

    CONSTRAINT "agent_keys_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "approval_links" (
    "token_hash" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "action" "approval_action" NOT NULL,
    "job_ids" TEXT[],
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approval_links_pkey" PRIMARY KEY ("token_hash")
);

-- CreateTable
CREATE TABLE "jd_analysis_cache" (
    "key" TEXT NOT NULL,
    "analysis" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "jd_analysis_cache_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "salary_market_scans" (
    "role" TEXT NOT NULL,
    "scanned_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "salary_market_scans_pkey" PRIMARY KEY ("role")
);

-- CreateIndex
CREATE INDEX "invite_codes_created_at_idx" ON "invite_codes"("created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "agent_keys_key_hash_key" ON "agent_keys"("key_hash");

-- CreateIndex
CREATE INDEX "approval_links_user_id_created_at_idx" ON "approval_links"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "approval_links_run_id_idx" ON "approval_links"("run_id");

-- CreateIndex
CREATE INDEX "approval_links_expires_at_idx" ON "approval_links"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "workflow_runs_id_user_id_key" ON "workflow_runs"("id", "user_id");

-- AddForeignKey
ALTER TABLE "agent_keys" ADD CONSTRAINT "agent_keys_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_links" ADD CONSTRAINT "approval_links_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_links" ADD CONSTRAINT "approval_links_run_id_user_id_fkey" FOREIGN KEY ("run_id", "user_id") REFERENCES "workflow_runs"("id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Hand-written (Prisma's schema can't say these):
ALTER TABLE "invite_codes" ADD CONSTRAINT "invite_codes_counts" CHECK ("uses" >= 0 AND "max_uses" BETWEEN 0 AND 1000);
ALTER TABLE "invite_codes" ADD CONSTRAINT "invite_codes_upper_case" CHECK ("code" = upper("code") AND "code" <> '');
ALTER TABLE "pending_signups" ADD CONSTRAINT "pending_signups_email_hash_hex" CHECK ("email_hash" ~ '^[0-9a-f]{40}$');
ALTER TABLE "agent_keys" ADD CONSTRAINT "agent_keys_key_hash_hex" CHECK ("key_hash" ~ '^[0-9a-f]{64}$');
ALTER TABLE "agent_keys" ADD CONSTRAINT "agent_keys_problem_dated" CHECK (("problem" IS NULL) = ("problem_at" IS NULL));
ALTER TABLE "approval_links" ADD CONSTRAINT "approval_links_token_hash_hex" CHECK ("token_hash" ~ '^[0-9a-f]{64}$');
ALTER TABLE "approval_links" ADD CONSTRAINT "approval_links_skip_has_no_jobs" CHECK ("action" = 'approve' OR cardinality(coalesce("job_ids", '{}')) = 0);
