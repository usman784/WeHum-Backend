CREATE TYPE "public"."fix_state" AS ENUM('queued', 'running', 'pr_open', 'needs_approval', 'merging', 'merged', 'deployed', 'failed', 'needs_human', 'rejected', 'reverted');--> statement-breakpoint
CREATE TABLE "bug_fix_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"report_id" uuid NOT NULL,
	"trigger" varchar(10) NOT NULL,
	"state" "fix_state" DEFAULT 'queued' NOT NULL,
	"hint" text,
	"approved_by" uuid,
	"run_url" text,
	"prs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"summary" text,
	"reason" text,
	"gate" jsonb,
	"release_target" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp (3) with time zone
);
--> statement-breakpoint
ALTER TABLE "bug_fix_runs" ADD CONSTRAINT "bug_fix_runs_report_id_bug_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."bug_reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bug_fix_runs_report_idx" ON "bug_fix_runs" USING btree ("report_id","created_at");--> statement-breakpoint
CREATE INDEX "bug_fix_runs_state_idx" ON "bug_fix_runs" USING btree ("state");