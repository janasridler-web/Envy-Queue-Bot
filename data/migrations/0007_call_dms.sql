CREATE TABLE `call_dm_off` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `call_dm_off_guild_id_user_id_unique` ON `call_dm_off` (`guild_id`,`user_id`);--> statement-breakpoint
ALTER TABLE `active_call` ADD `dm_message_id` text;