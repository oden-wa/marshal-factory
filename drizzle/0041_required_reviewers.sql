ALTER TABLE "repo_settings" ADD COLUMN "required_reviewers" text[] DEFAULT ARRAY['bugbot']::text[] NOT NULL;--> statement-breakpoint
UPDATE "repo_settings" SET "required_reviewers" = CASE WHEN "require_bugbot" THEN ARRAY['bugbot']::text[] ELSE ARRAY[]::text[] END;--> statement-breakpoint
ALTER TABLE "repo_settings" DROP COLUMN "require_bugbot";