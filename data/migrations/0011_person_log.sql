CREATE TABLE `person_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`text` text NOT NULL,
	`other_id` text,
	`time` integer NOT NULL,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `person_log_guild_id_user_id_index` ON `person_log` (`guild_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `person_log_time_index` ON `person_log` (`time`);