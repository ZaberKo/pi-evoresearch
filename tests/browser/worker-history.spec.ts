import { expect, test } from "@playwright/test";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { reference } from "../../src/pi/session-records.js";
import type { Worker } from "../../src/protocol/index.js";
import { workerSession } from "../support/worker-session.js";
import { connectionFixture } from "./connection-fixture.js";

test("Worker Full History and Context contain only its own compactions and messages", async ({
  page,
}) => {
  const f = await connectionFixture();
  try {
    const { parent, child } = await workerSession(f.root);
    unlinkSync(parent.getSessionFile()!);
    const worker: Worker = {
      worker_id: "childworker",
      research_id: f.research.research_id,
      parent_worker_id: "parentworker",
      parent_commit: f.research.baseline.commit,
      description: "Inspect this Worker's own history",
      assignment: {
        file_path: join(f.root, "assignment.md"),
        content: "Worker assignment",
      },
      status: "running",
      worktree_path: f.root,
      branch: "evo-childworker",
      experiment_path: join(f.root, "evo-childworker"),
      created_at: Date.now(),
      finished_at: null,
      final_commit: null,
      report: null,
      result: null,
      session: reference(child),
      researcher_session_snapshot: null,
      last_error: null,
    };
    f.store.mutate(f.research.research_id, "worker_session", (m) =>
      f.store.saveWorker(m, worker),
    );
    await page.goto(f.url.replace("/?", "/agents?agent=childworker&"));
    const conversation = page.locator(".agent-context-drawer");
    await expect(
      conversation.getByText("INITIAL_WORKER_SUMMARY", { exact: true }),
    ).toBeVisible();
    await expect(
      conversation.getByText("FIRST_WORKER_TASK", { exact: true }),
    ).toBeVisible();
    await expect(conversation).not.toContainText("PARENT_RAW");
    await conversation
      .getByRole("button", { name: "Full History", exact: true })
      .click();
    await expect(
      conversation.getByText("INITIAL_WORKER_SUMMARY", { exact: true }),
    ).toBeVisible();
    await expect(conversation).not.toContainText("PARENT_RAW");
    child.appendCompaction("LATEST_WORKER_SUMMARY", null, 200);
    const retained = child.appendMessage({
      role: "user",
      content: "AFTER_WORKER_COMPACT",
      timestamp: Date.now(),
    });
    f.store.mutate(f.research.research_id, "worker_session", (m) =>
      f.store.saveWorker(m, { ...worker, session: reference(child) }),
    );
    await expect(
      conversation.getByText("LATEST_WORKER_SUMMARY", { exact: true }),
    ).toBeVisible();
    await expect(
      conversation.getByText("FIRST_WORKER_TASK", { exact: true }),
    ).toBeVisible();
    await conversation
      .getByRole("button", { name: "Context", exact: true })
      .click();
    await expect(
      conversation.getByText("LATEST_WORKER_SUMMARY", { exact: true }),
    ).toBeVisible();
    await expect(
      conversation.getByText("AFTER_WORKER_COMPACT", { exact: true }),
    ).toBeVisible();
    await expect(
      conversation.getByText("INITIAL_WORKER_SUMMARY", { exact: true }),
    ).toHaveCount(0);
    await expect(
      conversation.getByText("FIRST_WORKER_TASK", { exact: true }),
    ).toHaveCount(0);
    await expect(conversation).not.toContainText("PARENT_RAW");

    child.appendCompaction("SECOND_WORKER_SUMMARY", retained, 300);
    f.store.mutate(f.research.research_id, "worker_session", (m) =>
      f.store.saveWorker(m, { ...worker, session: reference(child) }),
    );
    await expect(
      conversation.getByText("SECOND_WORKER_SUMMARY", { exact: true }),
    ).toBeVisible();
    await expect(
      conversation.getByText("LATEST_WORKER_SUMMARY", { exact: true }),
    ).toHaveCount(0);
    await expect(
      conversation.getByText("AFTER_WORKER_COMPACT", { exact: true }),
    ).toBeVisible();
  } finally {
    await page.close();
    await f.close();
  }
});
