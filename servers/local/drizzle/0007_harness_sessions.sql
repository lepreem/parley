ALTER TABLE `chat_messages` ADD `session` text;--> statement-breakpoint
ALTER TABLE `conversations` ADD `session_at_head` integer DEFAULT false NOT NULL;