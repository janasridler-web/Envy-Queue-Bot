CREATE TABLE `missed` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`type` text NOT NULL,
	`queue_names` text NOT NULL,
	`called_by` text,
	`time` integer NOT NULL,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `missed_guild_id_type_time_index` ON `missed` (`guild_id`,`type`,`time`);--> statement-breakpoint
ALTER TABLE `guild` ADD `ready_check_channel_id` text;--> statement-breakpoint
ALTER TABLE `prioritized` ADD `is_scheduled` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `queue` ADD `long_queue_wait_minutes` integer;--> statement-breakpoint
ALTER TABLE `schedule` ADD `last_run_at` integer;