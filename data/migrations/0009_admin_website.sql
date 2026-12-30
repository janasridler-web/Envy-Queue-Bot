CREATE TABLE `website_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text,
	`text` text NOT NULL,
	`time` integer NOT NULL,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `website_log_guild_id_time_index` ON `website_log` (`guild_id`,`time`);--> statement-breakpoint
ALTER TABLE `active_call` ADD `from_website` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `archived_member` ADD `missed` text;