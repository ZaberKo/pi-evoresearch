DROP TABLE `llm_requests`;
--> statement-breakpoint
DELETE FROM metadata
WHERE key GLOB 'llm_schedule_sequence/*' OR key GLOB 'llm_last_source/*';
