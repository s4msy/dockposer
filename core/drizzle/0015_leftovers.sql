CREATE TABLE `resource_owners` (
	`server_id` integer NOT NULL,
	`kind` text NOT NULL,
	`ref` text NOT NULL,
	`stack` text NOT NULL,
	`seen_at` integer NOT NULL,
	FOREIGN KEY (`server_id`) REFERENCES `servers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `resource_owners_idx` ON `resource_owners` (`server_id`,`kind`,`ref`,`stack`);