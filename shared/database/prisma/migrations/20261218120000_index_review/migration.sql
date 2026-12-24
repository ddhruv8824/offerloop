-- Index review (final phase): every foreign key has an index that leads with it, and
-- indexes no query uses are dropped. See shared/database/README.md, "Indexes".

-- DropIndex
DROP INDEX "approval_links_expires_at_idx";

-- DropIndex
DROP INDEX "approval_links_run_id_idx";

-- DropIndex
DROP INDEX "email_detections_user_id_state_idx";

-- DropIndex
DROP INDEX "users_email_idx";

-- DropIndex
DROP INDEX "workflow_runs_user_id_workflow_id_status_idx";

-- CreateIndex
CREATE INDEX "apply_queue_run_id_idx" ON "apply_queue"("run_id");

-- CreateIndex
CREATE INDEX "approval_links_run_id_user_id_idx" ON "approval_links"("run_id", "user_id");

-- CreateIndex
CREATE INDEX "email_detections_user_id_seq_idx" ON "email_detections"("user_id", "seq" DESC);

-- CreateIndex
CREATE INDEX "workflow_runs_workflow_id_idx" ON "workflow_runs"("workflow_id");

