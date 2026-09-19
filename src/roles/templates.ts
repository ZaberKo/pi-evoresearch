import { readFileSync } from "node:fs";
import Mustache from "mustache";

export type PromptTemplateName =
  | "research-files"
  | "worker-task"
  | "reviewer-task"
  | "review-evidence"
  | "review-feedback"
  | "worker-result"
  | "worker-report"
  | "result-batch"
  | "result-wakeup"
  | "result-closing"
  | "result-delivered"
  | "result-error"
  | "research-summary"
  | "reviewer-summary"
  | "worker-inheritance-summary"
  | "protected-summary"
  | "handoff-reference"
  | "researcher-memory"
  | "role-begin"
  | "role-resume"
  | "summary-conversation"
  | "worker-problem"
  | "proposal-budget"
  | "research-paused"
  | "limits-updated"
  | "researcher-retry"
  | "researcher-retry-requested"
  | "research-resumed"
  | "researcher-reloaded"
  | "review-no-earlier";

/** Program-owned Markdown templates, separate from Pi's slash-command templates.
 * Triple-brace fields preserve Markdown verbatim; values are never re-evaluated.
 */
export function promptTemplate(
  name: PromptTemplateName,
  values: Record<string, unknown> = {},
): string {
  const content = readFileSync(
    new URL("./templates/" + name + ".md", import.meta.url),
    "utf8",
  );
  return Mustache.render(content.replace(/\r?\n$/, ""), values);
}
