CREATE TABLE `privacy_policy` (
	`id` integer PRIMARY KEY DEFAULT 1 NOT NULL,
	`mode` text DEFAULT 'strict' NOT NULL,
	`settings` text,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	CONSTRAINT "privacy_policy_single_row" CHECK("privacy_policy"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE `database_connections` DROP COLUMN `privacy_mode`;--> statement-breakpoint
ALTER TABLE `database_connections` DROP COLUMN `privacy_settings`;