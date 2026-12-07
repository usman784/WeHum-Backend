CREATE TYPE "public"."bug_severity" AS ENUM('critical', 'high', 'medium', 'low');--> statement-breakpoint
CREATE TYPE "public"."bug_status" AS ENUM('new', 'planned', 'fixing', 'needs_approval', 'fixed_pending_release', 'deployed', 'resolved', 'rejected', 'duplicate');--> statement-breakpoint
CREATE TYPE "public"."bug_type" AS ENUM('crash', 'bug', 'ui', 'audio', 'subscription', 'content', 'other', 'feature');--> statement-breakpoint
CREATE TABLE "bug_report_images" (
	"id" uuid PRIMARY KEY NOT NULL,
	"report_id" uuid NOT NULL,
	"key" text NOT NULL,
	"position" smallint NOT NULL,
	"auto" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bug_reports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" bigserial NOT NULL,
	"user_id" uuid NOT NULL,
	"type" "bug_type" NOT NULL,
	"severity" "bug_severity",
	"title" varchar(120),
	"description" text NOT NULL,
	"screen" varchar(120),
	"flavor" varchar(10) NOT NULL,
	"context" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "bug_status" DEFAULT 'new' NOT NULL,
	"duplicate_of" uuid,
	"admin_note" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp (3) with time zone,
	CONSTRAINT "bug_reports_code_unique" UNIQUE("code")
);
--> statement-breakpoint
ALTER TABLE "bug_report_images" ADD CONSTRAINT "bug_report_images_report_id_bug_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."bug_reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bug_reports" ADD CONSTRAINT "bug_reports_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bug_report_images_report_idx" ON "bug_report_images" USING btree ("report_id","position");--> statement-breakpoint
CREATE INDEX "bug_reports_status_idx" ON "bug_reports" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "bug_reports_user_idx" ON "bug_reports" USING btree ("user_id","created_at");