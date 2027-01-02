ALTER TABLE `blacklist_report` ADD `witnesses` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `guild` ADD `blacklist_view_role_id` text;