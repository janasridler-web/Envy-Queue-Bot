DROP INDEX `schedule_queue_id_command_cron_timezone_unique`;--> statement-breakpoint
ALTER TABLE `schedule` ADD `subject_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `schedule` ADD `is_role` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `schedule` ADD `priority_order` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `schedule_queue_id_command_cron_timezone_subject_id_unique` ON `schedule` (`queue_id`,`command`,`cron`,`timezone`,`subject_id`);--> statement-breakpoint
ALTER TABLE `queue` ADD `schedule_display_toggle` integer DEFAULT true NOT NULL;