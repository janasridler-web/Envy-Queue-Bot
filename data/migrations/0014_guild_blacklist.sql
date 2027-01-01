CREATE TABLE `blacklist_account` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`entry_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`status` text NOT NULL,
	`time` integer NOT NULL,
	`channel_id` text,
	`message_id` text,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`entry_id`) REFERENCES `blacklist_entry`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `blacklist_account_guild_id_user_id_index` ON `blacklist_account` (`guild_id`,`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `blacklist_account_entry_id_user_id_unique` ON `blacklist_account` (`entry_id`,`user_id`);--> statement-breakpoint
CREATE TABLE `blacklist_entry` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`ign` text NOT NULL,
	`ign_key` text NOT NULL,
	`reason` text NOT NULL,
	`proof` text,
	`reporter_name` text,
	`added_by` text NOT NULL,
	`time` integer NOT NULL,
	`channel_id` text,
	`message_id` text,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `blacklist_entry_guild_id_ign_key_unique` ON `blacklist_entry` (`guild_id`,`ign_key`);--> statement-breakpoint
CREATE TABLE `blacklist_report` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`ign` text NOT NULL,
	`ign_key` text NOT NULL,
	`user_id` text,
	`reason` text NOT NULL,
	`proof` text,
	`reporter_id` text,
	`reporter_name` text NOT NULL,
	`time` integer NOT NULL,
	`channel_id` text,
	`message_id` text,
	`status` text DEFAULT 'waiting' NOT NULL,
	`decided_by` text,
	`decided_time` integer,
	`note` text,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `blacklist_report_guild_id_status_index` ON `blacklist_report` (`guild_id`,`status`);--> statement-breakpoint
ALTER TABLE `guild` ADD `blacklist_role_id` text;--> statement-breakpoint
ALTER TABLE `guild` ADD `blacklist_review_channel_id` text;--> statement-breakpoint
ALTER TABLE `guild` ADD `blacklist_form_channel_id` text;--> statement-breakpoint
ALTER TABLE `guild` ADD `blacklist_form_message_id` text;