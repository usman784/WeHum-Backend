CREATE TABLE "founding_grants" (
	"email" varchar(254) PRIMARY KEY NOT NULL,
	"name" varchar(200),
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
