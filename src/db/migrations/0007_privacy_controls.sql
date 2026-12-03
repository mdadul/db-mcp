ALTER TABLE `database_connections` ADD `privacy_mode` text DEFAULT 'strict' NOT NULL;--> statement-breakpoint
ALTER TABLE `database_connections` ADD `privacy_settings` text;--> statement-breakpoint
ALTER TABLE `query_logs` ADD `privacy_mode` text;--> statement-breakpoint
ALTER TABLE `query_logs` ADD `privacy_summary` text;