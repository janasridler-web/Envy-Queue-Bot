CREATE TABLE `accepted_call` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`queue_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`called_by` text NOT NULL,
	`game_channel` text NOT NULL,
	`message` text,
	`position_time` integer NOT NULL,
	`join_time` integer NOT NULL,
	`priority_order` integer,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`queue_id`) REFERENCES `queue`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `active_call` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`queue_id` integer NOT NULL,
	`member_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`queue_name` text NOT NULL,
	`called_by` text NOT NULL,
	`game_channel` text NOT NULL,
	`message_channel_id` text NOT NULL,
	`message_id` text,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `active_call_queue_id_unique` ON `active_call` (`queue_id`);--> statement-breakpoint
CREATE TABLE `hold` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`covered_user_id` text NOT NULL,
	`started_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `hold_guild_id_index` ON `hold` (`guild_id`);--> statement-breakpoint
CREATE TABLE `ready_check` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`user_id` text NOT NULL,
	`message_channel_id` text,
	`message_id` text,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ready_check_guild_id_user_id_unique` ON `ready_check` (`guild_id`,`user_id`);--> statement-breakpoint
ALTER TABLE `guild` ADD `hold_minutes` integer DEFAULT 30 NOT NULL;--> statement-breakpoint
ALTER TABLE `guild` ADD `holds_per_day` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `member` ADD `confirmed_time` integer;--> statement-breakpoint
ALTER TABLE `queue` ADD `call_timeout_minutes` integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE `queue` ADD `ready_check_minutes` integer;--> statement-breakpoint
ALTER TABLE `queue` ADD `ready_check_answer_minutes` integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE `queue` ADD `long_queue_size` integer;--> statement-breakpoint
ALTER TABLE `queue` ADD `long_queue_note` text;