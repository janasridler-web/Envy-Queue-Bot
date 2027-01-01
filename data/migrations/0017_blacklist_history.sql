ALTER TABLE `blacklist_entry` ADD `report_id` integer;--> statement-breakpoint
ALTER TABLE `blacklist_report` ADD `entry_id` integer REFERENCES blacklist_entry(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `blacklist_report` ADD `categories` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
UPDATE `blacklist_report` SET `entry_id` = (SELECT e.`id` FROM `blacklist_entry` e WHERE e.`guild_id` = `blacklist_report`.`guild_id` AND e.`ign_key` = `blacklist_report`.`ign_key`) WHERE `status` = 'approved';--> statement-breakpoint
UPDATE `blacklist_entry` SET `report_id` = (SELECT r.`id` FROM `blacklist_report` r WHERE r.`entry_id` = `blacklist_entry`.`id` AND r.`message_id` = `blacklist_entry`.`message_id`) WHERE `reporter_name` IS NOT NULL;