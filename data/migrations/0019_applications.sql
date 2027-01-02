CREATE TABLE `application` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`guild_id` text NOT NULL,
	`request_id` text NOT NULL,
	`user_id` text NOT NULL,
	`username` text,
	`answer` text,
	`status` text NOT NULL,
	`time` integer NOT NULL,
	FOREIGN KEY (`guild_id`) REFERENCES `guild`(`guild_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `application_guild_id_user_id_index` ON `application` (`guild_id`,`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `application_guild_id_request_id_unique` ON `application` (`guild_id`,`request_id`);--> statement-breakpoint
ALTER TABLE `guild` ADD `applications_toggle` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `guild` ADD `application_questions` text DEFAULT '[]' NOT NULL;