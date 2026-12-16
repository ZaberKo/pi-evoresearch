CREATE INDEX evaluations_status ON evaluations(research_id,json_extract(data, '$.status'));
--> statement-breakpoint
CREATE INDEX agent_runtimes_cleanup ON agent_runtimes(research_id,json_extract(data, '$.guard.cleanup.status'));
