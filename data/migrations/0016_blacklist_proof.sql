UPDATE `blacklist_entry` SET `reason` = `reason` || char(10) || `proof` WHERE `proof` IS NOT NULL;--> statement-breakpoint
UPDATE `blacklist_report` SET `reason` = `reason` || char(10) || `proof` WHERE `proof` IS NOT NULL;--> statement-breakpoint
ALTER TABLE `blacklist_entry` DROP COLUMN `proof`;--> statement-breakpoint
ALTER TABLE `blacklist_report` DROP COLUMN `proof`;