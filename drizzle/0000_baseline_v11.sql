CREATE TABLE `capabilities` (
	`token_hash` text PRIMARY KEY NOT NULL,
	`research_id` text NOT NULL,
	`role` text NOT NULL,
	`worker_id` text
);
--> statement-breakpoint
CREATE TABLE `evaluations` (
	`id` text PRIMARY KEY NOT NULL,
	`research_id` text NOT NULL,
	`worker_id` text NOT NULL,
	`data` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `evaluations_worker` ON `evaluations` (`research_id`,`worker_id`);--> statement-breakpoint
CREATE TABLE `events` (
	`research_id` text NOT NULL,
	`seq` integer NOT NULL,
	`type` text NOT NULL,
	`created_at` real NOT NULL,
	`effects` text NOT NULL,
	PRIMARY KEY(`research_id`, `seq`),
	FOREIGN KEY (`research_id`) REFERENCES `researches`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `inbox` (
	`id` text PRIMARY KEY NOT NULL,
	`research_id` text NOT NULL,
	`acknowledged_at` real,
	`data` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `inbox_pending` ON `inbox` (`research_id`,`acknowledged_at`);--> statement-breakpoint
CREATE TABLE `llm_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`research_id` text NOT NULL,
	`owner_pid` integer NOT NULL,
	`owner_start_identity` text NOT NULL,
	`source` text NOT NULL,
	`status` text NOT NULL,
	`created_at` real NOT NULL
);
--> statement-breakpoint
CREATE INDEX `llm_requests_queue` ON `llm_requests` (`research_id`,`status`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `metadata` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `receipts` (
	`research_id` text NOT NULL,
	`request_id` text NOT NULL,
	`kind` text NOT NULL,
	`response` text NOT NULL,
	`request_hash` text,
	PRIMARY KEY(`research_id`, `request_id`)
);
--> statement-breakpoint
CREATE TABLE `researches` (
	`id` text PRIMARY KEY NOT NULL,
	`data` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`research_id` text NOT NULL,
	`worker_id` text NOT NULL,
	`data` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `reviews_worker` ON `reviews` (`research_id`,`worker_id`);--> statement-breakpoint
CREATE TABLE `rpc_calls` (
	`id` text PRIMARY KEY NOT NULL,
	`research_id` text NOT NULL,
	`target` text NOT NULL,
	`method` text NOT NULL,
	`args` text NOT NULL,
	`result` text,
	`error_message` text,
	`error_code` text,
	`created_at` real NOT NULL,
	`finished_at` real
);
--> statement-breakpoint
CREATE INDEX `rpc_calls_pending` ON `rpc_calls` (`research_id`,`target`,`finished_at`);--> statement-breakpoint
CREATE TABLE `session_files` (
	`research_id` text NOT NULL,
	`session_id` text NOT NULL,
	`file_path` text NOT NULL,
	PRIMARY KEY(`research_id`, `session_id`)
);
--> statement-breakpoint
CREATE TABLE `workers` (
	`id` text PRIMARY KEY NOT NULL,
	`research_id` text NOT NULL,
	`parent_worker_id` text,
	`status` text NOT NULL,
	`created_at` real NOT NULL,
	`data` text NOT NULL,
	FOREIGN KEY (`research_id`) REFERENCES `researches`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `workers_research_status` ON `workers` (`research_id`,`status`,`created_at`);