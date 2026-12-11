CREATE TYPE "public"."job_source" AS ENUM('audio', 'video', 'youtube');--> statement-breakpoint
ALTER TABLE "audio_transcription_jobs" ALTER COLUMN "source" SET DATA TYPE "public"."job_source" USING "source"::"public"."job_source";--> statement-breakpoint
-- A transcript from before timestamps were kept gets none, rather than
-- blocking the deploy. The table refuses updates, so the trigger steps aside.
ALTER TABLE "transcript_contents" DISABLE TRIGGER "transcript_contents_immutable";--> statement-breakpoint
UPDATE "transcript_contents" SET "segments" = '[]'::jsonb WHERE "segments" IS NULL;--> statement-breakpoint
ALTER TABLE "transcript_contents" ENABLE TRIGGER "transcript_contents_immutable";--> statement-breakpoint
ALTER TABLE "transcript_contents" ALTER COLUMN "segments" SET NOT NULL;--> statement-breakpoint
-- NOT VALID: a YouTube job from before its video was kept stays as it is;
-- every row written from now on is held to the rule.
ALTER TABLE "audio_transcription_jobs" ADD CONSTRAINT "audio_transcription_jobs_youtube_video" CHECK (("audio_transcription_jobs"."source" = 'youtube') = ("audio_transcription_jobs"."youtube_video_id" is not null)) NOT VALID;--> statement-breakpoint
-- A claim from before its time was kept can never be released or expire.
UPDATE "conversations" SET "active_turn_claim_token" = NULL, "active_turn_claimed_at" = NULL WHERE ("active_turn_claim_token" IS NULL) <> ("active_turn_claimed_at" IS NULL);--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_turn_claim_whole" CHECK (("conversations"."active_turn_claim_token" is null) = ("conversations"."active_turn_claimed_at" is null));
