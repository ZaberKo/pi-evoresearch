CREATE TABLE `agent_runtimes` (
	`research_id` text NOT NULL,
	`role` text NOT NULL,
	`agent_id` text NOT NULL,
	`data` text NOT NULL,
	PRIMARY KEY(`research_id`, `role`, `agent_id`),
	FOREIGN KEY (`research_id`) REFERENCES `researches`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `supervisor_runtimes` (
	`research_id` text NOT NULL,
	`instance_id` text NOT NULL,
	`data` text NOT NULL,
	PRIMARY KEY(`research_id`, `instance_id`),
	FOREIGN KEY (`research_id`) REFERENCES `researches`(`id`) ON UPDATE no action ON DELETE no action
);
