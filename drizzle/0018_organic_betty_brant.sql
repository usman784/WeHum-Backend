CREATE TABLE "website_memberships" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"plan" varchar(10) NOT NULL,
	"started_at" timestamp (3) with time zone NOT NULL,
	"ends_at" timestamp (3) with time zone NOT NULL,
	"renewing" boolean DEFAULT true NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "website_memberships" ADD CONSTRAINT "website_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "website_memberships_renew_idx" ON "website_memberships" USING btree ("renewing","ends_at");