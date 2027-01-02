CREATE TABLE `blacklist_removed` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`ign` text NOT NULL,
	`ign_key` text NOT NULL,
	`reason` text NOT NULL,
	`categories` text DEFAULT '[]' NOT NULL,
	`user_ids` text DEFAULT '[]' NOT NULL,
	`removed_by` text NOT NULL,
	`time` integer NOT NULL,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `blacklist_removed_guild_id_ign_key_unique` ON `blacklist_removed` (`guild_id`,`ign_key`);