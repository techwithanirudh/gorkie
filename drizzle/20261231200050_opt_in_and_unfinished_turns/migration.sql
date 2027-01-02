CREATE TABLE "unfinished_turns" (
	"thread_id" text,
	"message_id" text,
	"user_id" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "unfinished_turns_pk" PRIMARY KEY("thread_id","message_id")
);
--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "opted_in_at" timestamp with time zone;