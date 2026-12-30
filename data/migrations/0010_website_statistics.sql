CREATE TABLE `queue_event` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`queue_id` integer NOT NULL,
	`type` text NOT NULL,
	`wait_minutes` integer,
	`time` integer NOT NULL,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`queue_id`) REFERENCES `queue`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `queue_event_guild_id_time_index` ON `queue_event` (`guild_id`,`time`);