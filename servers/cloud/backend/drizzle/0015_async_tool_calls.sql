CREATE TYPE "public"."async_tool_call_status" AS ENUM('pending', 'ready', 'resuming', 'resumed', 'failed');--> statement-breakpoint
CREATE TABLE "async_tool_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"conversation_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"tool_name" text NOT NULL,
	"kind" text NOT NULL,
	"resource_id" text NOT NULL,
	"tier" text NOT NULL,
	"chosen_model_id" text NOT NULL,
	"reasoning_effort" text,
	"web_search" boolean NOT NULL,
	"status" "async_tool_call_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"resume_claimed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "async_tool_calls" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "tool_result_of" text;--> statement-breakpoint
ALTER TABLE "async_tool_calls" ADD CONSTRAINT "async_tool_calls_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "async_tool_calls" ADD CONSTRAINT "async_tool_calls_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "async_tool_calls" ADD CONSTRAINT "async_tool_calls_message_id_chat_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."chat_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "async_tool_calls_resource_idx" ON "async_tool_calls" USING btree ("kind","resource_id","status");--> statement-breakpoint
CREATE INDEX "async_tool_calls_status_created_idx" ON "async_tool_calls" USING btree ("status","created_at");