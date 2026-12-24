CREATE TABLE `hold_request` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`queue_name` text NOT NULL,
	`message_channel_id` text NOT NULL,
	`message_id` text,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hold_request_guild_id_user_id_unique` ON `hold_request` (`guild_id`,`user_id`);--> statement-breakpoint
ALTER TABLE `guild` ADD `hold_interval_minutes` integer DEFAULT 1440 NOT NULL;--> statement-breakpoint
ALTER TABLE `queue` ADD `ready_check_attempts` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `ready_check` ADD `attempt` integer DEFAULT 1 NOT NULL;