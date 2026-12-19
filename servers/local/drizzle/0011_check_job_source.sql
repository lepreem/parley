PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_audio_transcription_jobs` (
	`audio_upload_id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`youtube_video_id` text,
	`YT_use_captions_if_available` integer,
	`status` text DEFAULT 'queued' NOT NULL,
	`error` text,
	`claim_token` text,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`audio_upload_id`) REFERENCES `attachment_uploads`(`attachment_upload_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "audio_transcription_jobs_status" CHECK("__new_audio_transcription_jobs"."status" in ('queued', 'processing', 'completed', 'failed')),
	CONSTRAINT "audio_transcription_jobs_source" CHECK("__new_audio_transcription_jobs"."source" in ('audio', 'video', 'youtube'))
);
--> statement-breakpoint
INSERT INTO `__new_audio_transcription_jobs`("audio_upload_id", "source", "youtube_video_id", "YT_use_captions_if_available", "status", "error", "claim_token", "updated_at") SELECT "audio_upload_id", "source", "youtube_video_id", "YT_use_captions_if_available", "status", "error", "claim_token", "updated_at" FROM `audio_transcription_jobs`;--> statement-breakpoint
DROP TABLE `audio_transcription_jobs`;--> statement-breakpoint
ALTER TABLE `__new_audio_transcription_jobs` RENAME TO `audio_transcription_jobs`;--> statement-breakpoint
PRAGMA foreign_keys=ON;