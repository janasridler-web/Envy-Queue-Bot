CREATE TABLE `away` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`username` text NOT NULL,
	`start_date` text NOT NULL,
	`back_date` text NOT NULL,
	`activity` text NOT NULL,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `away_guild_id_back_date_index` ON `away` (`guild_id`,`back_date`);--> statement-breakpoint
ALTER TABLE `guild` ADD `away_channel_id` text;--> statement-breakpoint
ALTER TABLE `guild` ADD `away_message_id` text;