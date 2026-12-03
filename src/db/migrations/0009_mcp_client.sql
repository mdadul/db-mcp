ALTER TABLE `query_logs` ADD `client_name` text;--> statement-breakpoint
ALTER TABLE `query_logs` ADD `client_version` text;--> statement-breakpoint
ALTER TABLE `tool_calls` ADD `client_name` text;--> statement-breakpoint
ALTER TABLE `tool_calls` ADD `client_version` text;