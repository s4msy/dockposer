DROP INDEX `resource_owners_idx`;--> statement-breakpoint
ALTER TABLE `resource_owners` ADD `stack_kind` text DEFAULT 'stack' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `resource_owners_idx` ON `resource_owners` (`server_id`,`kind`,`ref`,`stack`,`stack_kind`);