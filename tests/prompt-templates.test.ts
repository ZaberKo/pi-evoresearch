import { expect, it } from "vitest";
import { promptTemplate } from "../src/roles/templates.js";

it("preserves Markdown, shell variables and literal template syntax in evidence", () => {
  const feedback =
    "# Findings\n\n`a < b && x > 0`\n\n$1 $ARGUMENTS {{{worker_id}}} {{#x}}text{{/x}}\n| A | B |\n|---|---|";
  const rendered = promptTemplate("review-feedback", {
    review_id: "r1",
    feedback,
  });
  expect(rendered).toBe("Review r1:\n\n" + feedback);
  const report = promptTemplate("worker-report", {
    notification: "Worker completed",
    report: rendered,
  });
  expect(report).toContain(feedback);
  expect(report).not.toContain("&lt;");
  expect(
    promptTemplate("result-batch", {
      count: 2,
      reports: report + "\n\n---\n\n" + report,
    }),
  ).toContain("Completed Worker results (2)");
});
