CREATE TABLE "runner_admission" (
	"id" text PRIMARY KEY NOT NULL,
	"phase" text NOT NULL,
	"attempt" text NOT NULL,
	"target_sha" text,
	"replay" jsonb,
	"builds" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runner_admission_observations" (
	"machine_id" text PRIMARY KEY NOT NULL,
	"boot_id" text NOT NULL,
	"runner_sha" text,
	"attempt" text,
	"phase" text NOT NULL,
	"reason" text,
	"observed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runner_admission_permits" (
	"id" text PRIMARY KEY NOT NULL,
	"machine_id" text NOT NULL,
	"boot_id" text NOT NULL,
	"attempt" text NOT NULL,
	"phase" text NOT NULL,
	"grant" text NOT NULL,
	"step" text NOT NULL,
	"subject" text,
	"started_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
INSERT INTO "runner_admission" ("id", "phase", "attempt", "updated_at", "updated_by") VALUES ('factory', 'normal', 'initial', now(), 'migration 0042') ON CONFLICT DO NOTHING;
