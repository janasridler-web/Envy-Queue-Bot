ALTER TABLE `blacklist_entry` ADD `guild_name` text;--> statement-breakpoint
ALTER TABLE `blacklist_entry` ADD `categories` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `blacklist_report` ADD `guild_name` text;