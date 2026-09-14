import { test, expect } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../src/store/index.js";
import { ResearchService } from "../src/supervisor/service.js";
import { startServer } from "../src/server/index.js";
import { mergeConfig } from "../src/config/index.js";
import type {
  Research,
  Worker,
  TaskLimits,
  TaskSpec,
  Evaluation,
} from "../src/protocol/index.js";
test("real dashboard supports PF, one-worker radar, history, queue/steer, and mobile browsing", async ({
  page,
}) => {
  const root = mkdtempSync(join(tmpdir(), "evo-browser-")),
    store = new Store(join(root, "state.db"));
  const limits: TaskLimits = {
    max_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
    max_repairs: null,
  };
  const config = mergeConfig();
  const task = {
    repo: root,
    title: "Architecture search",
    goal: "Improve objective trade-offs",
    path: join(root, "research.md"),
    base_commit: "a".repeat(40),
    limits,
    primary: [
      { key: "accuracy", direction: "max", description: "Validation accuracy" },
      { key: "latency", direction: "min", description: "Evaluation latency" },
      { key: "memory", direction: "min", description: "Peak memory" },
    ],
    auxiliary: [],
    evaluation: {
      command: "unused",
      working_directory: ".",
      setup_commands: [],
      pass_environment: [],
      inputs: [],
    },
  } as unknown as TaskSpec;
  const research: Research = {
    research_id: "browserresearch",
    directory: root,
    task,
    config,
    status: "running",
    pause_reason: null,
    created_at: Date.now() - 15000,
    state_seq: 0,
    accepted_proposals: 4,
    researcher_epoch: 1,
    researcher_session: null,
    researcher_status: "idle",
    limits,
    address: null,
    instance_id: "browser-instance",
    owner_pid: null,
    owner_start: null,
    last_error: null,
  };
  store.createResearch(research);
  const ids = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd"];
  for (let i = 0; i < 4; i++) {
    const worker: Worker = {
      worker_id: ids[i]!,
      research_id: research.research_id,
      parent_worker_id: i === 2 ? ids[0]! : null,
      parent_commit: task.base_commit,
      status: i === 3 ? "running" : "completed",
      assignment: "# Candidate " + i + "\nChange the implementation.",
      assignment_hash: "hash" + i,
      assignment_title: "Candidate " + i,
      worktree: root,
      branch: "worker-" + i,
      record_directory: "evo-" + ids[i],
      created_at: research.created_at + i * 1000,
      completed_at: i === 3 ? null : research.created_at + 5000 + i * 1000,
      completed_seq: i + 2,
      final_commit: i === 3 ? null : task.base_commit,
      candidate_commit: null,
      code_hash: null,
      report_path: null,
      metrics:
        i === 3
          ? null
          : {
              primary: {
                accuracy: 0.8 + i * 0.05,
                latency: 10 + i * 5,
                memory: 100 - i * 10,
              },
              auxiliary: { notes: "Measured" },
            },
      session: null,
      source: {
        session: null,
        state_seq: 1,
        assignment_hash: "hash",
        config: config.effective,
      },
      repair_count: 0,
      error: null,
      runner_token: "DO-NOT-EXPOSE",
    };
    store.mutate(research.research_id, "worker_changed", (m) =>
      store.saveWorker(m, worker),
    );
  }
  const review = {
    review_id: "review-first",
    research_id: research.research_id,
    worker_id: ids[0]!,
    candidate_commit: task.base_commit,
    code_hash: "hash",
    verdict: "pass" as const,
    feedback: "Proposal implemented correctly",
    evidence: ["model.ts"],
    session: null,
    created_at: Date.now(),
  };
  store.mutate(research.research_id, "review_changed", (m) =>
    store.saveReview(m, review),
  );
  for (let run = 1; run <= 2; run++) {
    const path = join(root, "run-" + run + ".log");
    writeFileSync(path, "EVIDENCE FROM RUN " + run);
    const evaluation: Evaluation = {
      evaluation_id: "evaluation-" + run,
      research_id: research.research_id,
      worker_id: ids[0]!,
      run_number: run,
      output_directory: join(root, "run-" + run),
      candidate_commit: task.base_commit,
      code_hash: "hash",
      command: "python model.py",
      status: "succeeded",
      created_at: Date.now(),
      ended_at: Date.now(),
      pid: null,
      process_start: null,
      exit_code: 0,
      metrics: null,
      log_path: path,
      error: null,
    };
    store.mutate(research.research_id, "evaluation_changed", (m) => {
      store.saveEvaluation(m, evaluation);
      store.watermark(
        research.research_id,
        "log:" + evaluation.evaluation_id,
        m.research.state_seq + 1,
        path,
        Buffer.byteLength("EVIDENCE FROM RUN " + run),
      );
    });
  }
  const service = new ResearchService(store, research.research_id);
  const server = await startServer(store, service, {
    webDirectory: resolve("dist/web"),
  });
  const token = store.issueToken(research.research_id, "admin");
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.goto(server.address + "/#token=" + token);
    await expect(
      page.getByRole("heading", { name: "Architecture search" }),
    ).toBeVisible();
    await expect(page.getByText("Supervisor connected")).toBeVisible();
    await expect(page).not.toHaveURL(/token=/);
    const payload = await page.evaluate(
      async () => await (await fetch("/api/snapshot")).text(),
    );
    expect(payload).not.toContain("runner_token");
    expect(payload).not.toContain("DO-NOT-EXPOSE");
    await page.getByRole("button", { name: /Results/ }).click();
    await expect(
      page.getByRole("img", { name: "Pareto frontier parallel coordinates" }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Valid completions", exact: true })
      .click();
    await page
      .getByRole("button", { name: ids[0], exact: true })
      .first()
      .press("Enter");
    await expect(
      page.getByRole("img", { name: "Primary objectives for " + ids[0] }),
    ).toBeVisible();
    await page.getByRole("button", { name: "runs", exact: true }).click();
    await expect(
      page.getByText("EVIDENCE FROM RUN 2", { exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "View run-1 log", exact: true })
      .click();
    await expect(
      page.getByText("EVIDENCE FROM RUN 1", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("EVIDENCE FROM RUN 2", { exact: true }),
    ).toHaveCount(0);
    await page
      .getByRole("button", { name: /Activity/, exact: false })
      .first()
      .click();
    await expect(
      page.getByRole("heading", { name: "Implementation reviews" }),
    ).toBeVisible();
    await page
      .getByText("Reviewer · " + ids[0] + " · pass", { exact: true })
      .click();
    await expect(
      page.getByText("Proposal implemented correctly", { exact: true }),
    ).toBeVisible();
    await page
      .getByText("Worker " + ids[0] + " · run-1 · succeeded", { exact: true })
      .click();
    await expect(
      page
        .locator("details[open]")
        .getByText("Execution evaluation-1", { exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: /Population/, exact: false })
      .first()
      .click();
    await page.screenshot({
      path: "/tmp/evoresearch-dashboard.png",
      fullPage: true,
    });
    await page
      .getByRole("slider", { name: "History event sequence" })
      .fill("1");
    await expect(page.getByText(/Historical state · sequence 1/)).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Pause/ }).first(),
    ).toBeDisabled();
    await expect(
      page.getByRole("heading", { name: "Candidate 0", exact: true }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Live", exact: true }).click();
    await expect(
      page.getByRole("button", { name: /Pause/ }).first(),
    ).toBeEnabled();
    await page
      .getByRole("button", { name: /Researcher/, exact: false })
      .first()
      .click();
    await page
      .getByLabel("Message Researcher")
      .fill("Explore the smaller model.");
    await page.getByLabel("Message delivery").selectOption("steer");
    await page.getByRole("button", { name: /Send message/ }).click();
    await expect
      .poll(() => store.messages(research.research_id).length)
      .toBe(1);
    expect(store.messages(research.research_id)[0]).toMatchObject({
      text: "Explore the smaller model.",
      mode: "steer",
    });
    await page.getByRole("button", { name: /Population/ }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator(".mobile-worker-list")).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: "/tmp/evoresearch-dashboard-mobile.png",
      fullPage: true,
    });
    expect(errors).toEqual([]);
  } finally {
    await page.close();
    await server.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
