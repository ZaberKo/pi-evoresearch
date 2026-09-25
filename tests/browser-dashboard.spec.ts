import { researchFixtureDocuments } from "../src/dev/fixture-spec.js";
import { baselineFixture } from "./helpers/baseline.js";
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
for (const objectiveCount of [2, 3]) {
  test(`real dashboard supports ${objectiveCount}-objective PF, metric selection, history, queue/steer, and mobile browsing`, async ({
    page,
  }) => {
    const root = mkdtempSync(join(tmpdir(), "evo-browser-")),
      store = new Store(join(root, "state.db"));
    const limits: TaskLimits = {
      max_concurrent_workers: null,
      max_proposals: null,
      max_walltime: null,
      max_parallel_evaluations: null,
      evaluation_timeout_seconds: null,
    };
    const config = mergeConfig();
    const task = {
      repo: root,
      title: "Architecture search",

      path: join(root, "research.md"),
      base_branch: "evo-baseline-aaaaaaa",
      limits,
      primary: [
        {
          key: "accuracy",
          direction: "max",
          description: "Validation accuracy",
        },
        { key: "latency", direction: "min", description: "Evaluation latency" },
        { key: "memory", direction: "min", description: "Peak memory" },
      ].slice(0, objectiveCount),
      auxiliary: [
        { key: "energy", description: "Energy used" },
        { key: "notes", description: "Observations" },
        { key: "optional_note", description: "Optional text observation" },
        { key: "named_note", description: "Named observation" },
      ],
    } as unknown as TaskSpec;
    const research: Research = {
      baseline: baselineFixture(root, "a".repeat(40), {
        primary: Object.fromEntries(
          task.primary.map((objective) => [
            objective.key,
            objective.direction === "max" ? 0 : 1000,
          ]),
        ),
        auxiliary: {
          energy: 500,
          notes: "Baseline observation",
          named_note: "Measured constructor field",
        },
      }),
      research_id: "browserresearch",
      directory: root,
      ...researchFixtureDocuments(task),
      config,
      status: "running",
      pause_reason: null,
      created_at: Date.now() - 15000,
      state_version: 0,
      worker_launches: 4,
      researcher_refresh_count: 1,
      researcher_session: null,
      researcher_status: "idle",
      limits,
      api_address: null,
      instance_id: "browser-instance",
      process_id: null,
      process_start_identity: null,
      last_error: null,
    };
    store.createResearch(research);
    const ids = [
      "aaaaaaaaaaaa",
      "bbbbbbbbbbbb",
      "cccccccccccc",
      "dddddddddddd",
    ];
    for (let i = 0; i < 4; i++) {
      const worker: Worker = {
        worker_id: ids[i]!,
        research_id: research.research_id,
        parent_worker_id: i === 2 ? ids[0]! : null,
        parent_commit: research.baseline.commit,
        status: i === 3 ? "running" : "completed",
        description: "Candidate " + i,
        assignment: {
          file_path: resolve(resolve(root, "evo-" + ids[i]), "assignment.md"),
          content: "# Candidate " + i + "\nChange the implementation.",
        },
        worktree_path: root,
        branch: "worker-" + i,
        experiment_path: resolve(root, "evo-" + ids[i]),
        created_at: research.created_at + i * 1000,
        finished_at: i === 3 ? null : research.created_at + 5000 + i * 1000,

        final_commit: i === 3 ? null : research.baseline.commit,
        candidate_commit: null,
        report: null,
        result:
          i === 3
            ? null
            : {
                selected_runs: [1],
                primary: {
                  accuracy: 0.8 + i * 0.05,
                  latency: 10 + i * 5,
                  memory: 100 - i * 10,
                },
                auxiliary: {
                  notes: "Measured",
                  energy: i === 2 ? null : 50 + i * 10,
                },
              },
        session: null,
        researcher_session_snapshot: null,
        last_error: null,
        runner_token: "DO-NOT-EXPOSE",
      };
      store.mutate(research.research_id, "worker_changed", (m) =>
        store.saveWorker(m, worker),
      );
    }
    const nativeSession = (name: string, count = 1) => {
      const path = join(root, name + ".jsonl");
      const entries = [
        {
          type: "custom",
          id: "system",
          parentId: null,
          customType: "evoresearch.system_prompt",
          data: name + " SYSTEM PROMPT",
        },
        ...Array.from({ length: count }, (_, i) => ({
          type: "message",
          id: "old" + i,
          parentId: i ? "old" + (i - 1) : "system",
          message: { role: "user", content: name + " EARLIER " + i },
        })),
        {
          type: "message",
          id: "kept",
          parentId: "old" + (count - 1),
          message: { role: "user", content: name + " RETAINED MESSAGE" },
        },
        {
          type: "compaction",
          id: "compact",
          parentId: "kept",
          firstKeptEntryId: "kept",
          summary: name + " SUMMARY",
          tokensBefore: 100,
        },
      ];
      const text = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
      writeFileSync(path, text);
      return {
        path,
        bytes: Buffer.byteLength(text),
        session: {
          file_path: path,
          session_id: name,
          leaf_id: "compact",
          branch_hash: "test",
        },
      };
    };
    const reviewSession = nativeSession("REVIEWER");
    const workerSession = nativeSession("WORKER");
    const researcherSession = nativeSession("RESEARCHER", 105);
    const review = {
      review_id: "review-first",
      research_id: research.research_id,
      worker_id: ids[0]!,
      candidate_commit: research.baseline.commit,
      code_hash: "hash",
      feedback: "Proposal implemented correctly",
      session: reviewSession.session,
      created_at: Date.now(),
    };
    store.mutate(research.research_id, "review_changed", (m) =>
      store.saveReview(m, review),
    );
    for (const [target, session] of [
      ["researcher", researcherSession],
      [ids[0]!, workerSession],
      ["reviewer:" + ids[0], reviewSession],
    ] as const) {
      store.watermark(
        research.research_id,
        target,
        store.getResearch(research.research_id).state_version,
        session.path,
        session.bytes,
      );
    }
    for (let run = 1; run <= 2; run++) {
      const path = join(root, "run-" + run + ".log");
      writeFileSync(path, "EVIDENCE FROM RUN " + run);
      const evaluation: Evaluation = {
        evaluation_id: "evaluation-" + run,
        research_id: research.research_id,
        worker_id: ids[0]!,
        run_number: run,
        output_directory: join(root, "run-" + run),
        candidate_commit: research.baseline.commit,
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
          m.research.state_version + 1,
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
      const instructions = page.locator(".research-instructions");
      await instructions.locator("summary").click();
      await expect(instructions.locator("article")).toContainText(
        "Measure the declared objectives.",
      );
      await expect(instructions.locator("code.language-yaml")).toContainText(
        "title: ",
      );
      await instructions.locator("summary").click();
      await expect(page).not.toHaveURL(/token=/);
      // Queue changes are live mailbox data, not research-history events.
      const queueSeq = service.research().state_version;
      store.enqueue(
        research.research_id,
        "supervisor",
        "begin_evaluation",
        {
          worker_id: ids[3],
          command: "queued experiment",
        },
        "browser-queued",
      );
      await expect(
        page.getByText("Waiting for experiment", { exact: true }).first(),
      ).toBeVisible();
      expect(service.research().state_version).toBe(queueSeq);
      store.finish("browser-queued", null, "cancelled", "request_cancelled");
      await expect(
        page.getByText("Waiting for experiment", { exact: true }),
      ).toHaveCount(0);

      const payload = await page.evaluate(
        async () => await (await fetch("/api/snapshot")).text(),
      );
      expect(payload).not.toContain("runner_token");
      expect(payload).not.toContain("DO-NOT-EXPOSE");
      await page.locator('.react-flow__node[data-id="baseline"]').click();
      await expect(
        page.getByRole("heading", { name: "Baseline", exact: true }),
      ).toBeVisible();
      await expect(page.locator(".detail")).toContainText(
        "Baseline observation",
      );
      await expect(
        page
          .locator(".detail dl > div")
          .filter({ has: page.getByText("optional_note", { exact: true }) })
          .locator("dd"),
      ).toHaveText("Not measured");
      await expect(page.locator(".detail")).toContainText(
        "Measured constructor field",
      );
      await expect(page.locator(".detail")).toContainText(
        "evo-baseline-aaaaaaa",
      );
      const baselineRadar = page.locator(
        '.metric-chart[aria-label="Worker radar"]',
      );
      await baselineRadar
        .getByRole("checkbox", { name: "energy", exact: true })
        .check();
      for (const radius of await baselineRadar
        .locator("svg circle")
        .evaluateAll((nodes) =>
          nodes.map((node) =>
            Math.hypot(
              Number(node.getAttribute("cx")) - 180,
              Number(node.getAttribute("cy")) - 180,
            ),
          ),
        )) {
        expect(radius).toBeCloseTo(53);
      }
      await expect(baselineRadar.locator(".baseline-ring")).toHaveCount(1);
      await baselineRadar
        .getByRole("button", { name: "Reset ranges to this frame" })
        .click();
      await page.screenshot({
        path: `/tmp/evoresearch-baseline-${objectiveCount}.png`,
      });
      await page
        .getByRole("button", { name: "Close details", exact: true })
        .click();
      await page.getByRole("button", { name: /Results/ }).click();
      const progress = page.getByRole("img", {
        name: "accuracy measured results and historical best",
        exact: true,
      });
      await expect(
        progress.locator('circle[aria-label="baseline accuracy 0"]'),
      ).toHaveAttribute("cx", "56");
      await expect(progress.locator("circle")).toHaveCount(4);
      await page
        .getByRole("button", { name: "Valid completions", exact: true })
        .click();
      await expect(progress).toContainText("3 valid workers");
      await expect(
        progress.locator('circle[aria-label="baseline accuracy 0"]'),
      ).toHaveAttribute("cx", "56");

      await expect(
        page.getByRole("img", { name: "Pareto frontier parallel coordinates" }),
      ).toBeVisible();
      const coordinates = page.locator(
        '.metric-chart[aria-label="Frontier coordinates"]',
      );
      await expect(coordinates.getByRole("group")).toHaveCount(0);
      await expect(page.locator(".frontier-curve")).toHaveCount(1);
      await page.screenshot({
        path: `/tmp/evoresearch-results-${objectiveCount}.png`,
        fullPage: true,
      });
      const metricOptions = page.getByRole("group", {
        name: "Chart metrics",
        exact: true,
      });
      const primaryAxes = metricOptions.locator("label.metric-primary");
      const auxiliaryAxes = metricOptions.locator("label.metric-auxiliary");
      await expect(primaryAxes.getByRole("checkbox")).toHaveCount(
        objectiveCount,
      );
      await expect(auxiliaryAxes.getByRole("checkbox")).toHaveCount(1);
      await expect(
        auxiliaryAxes.getByRole("checkbox", { name: "energy", exact: true }),
      ).not.toBeChecked();
      for (const checkbox of await primaryAxes.getByRole("checkbox").all())
        await checkbox.uncheck();
      await expect(
        coordinates.getByText("Select at least one metric to display."),
      ).toBeVisible();
      await primaryAxes
        .getByRole("checkbox", { name: "accuracy", exact: true })
        .check();
      await expect(coordinates.locator("svg circle")).toHaveCount(3);
      expect(await coordinates.locator("svg").innerHTML()).not.toMatch(
        /NaN|Infinity/,
      );
      await auxiliaryAxes
        .getByRole("checkbox", { name: "energy", exact: true })
        .check();
      await expect(coordinates.locator(".metric-axis")).toHaveCount(2);
      await expect(page.locator(".chart-grid .chart-card")).toHaveCount(2);
      await expect(
        page.getByRole("img", { name: "energy measured results", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("img", { name: "accuracy versus energy", exact: true }),
      ).toBeVisible();
      await expect(coordinates.locator("svg circle")).toHaveCount(5);
      await expect(
        coordinates.getByText(/Missing or nonnumeric observations leave gaps/),
      ).toBeVisible();
      // Choosing observations must not alter which Workers belong to the frontier.
      await expect(
        coordinates.getByRole("button", { name: /^[abcd]{12}$/ }),
      ).toHaveCount(3);
      // All result charts share the controls and remain usable on a narrow display.
      await page.setViewportSize({ width: 390, height: 844 });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      const cards = await page
        .locator(".chart-grid > .chart-card")
        .evaluateAll((nodes) =>
          nodes.map((node) => node.getBoundingClientRect().left),
        );
      expect(new Set(cards).size).toBe(1);
      await page.screenshot({
        path: `/tmp/evoresearch-results-${objectiveCount}-mobile.png`,
        fullPage: true,
      });
      await page.setViewportSize({ width: 1440, height: 1000 });
      for (const checkbox of await primaryAxes.getByRole("checkbox").all())
        await checkbox.check();
      await coordinates
        .getByRole("button", { name: ids[2], exact: true })
        .press("Enter");
      const incompleteRadar = page.locator(
        '.metric-chart[aria-label="Worker radar"]',
      );
      await incompleteRadar
        .getByRole("checkbox", { name: "energy", exact: true })
        .check();
      await expect(
        incompleteRadar.getByText(
          /Missing or nonnumeric observations leave gaps/,
        ),
      ).toBeVisible();
      await expect(incompleteRadar.locator("svg circle")).toHaveCount(
        objectiveCount,
      );
      await expect(incompleteRadar.locator("svg path")).toHaveAttribute(
        "fill",
        "none",
      );
      expect(
        await incompleteRadar.locator("svg path").getAttribute("d"),
      ).not.toContain("Z");
      await page
        .getByRole("button", { name: "Close details", exact: true })
        .click();
      await page.getByRole("button", { name: /Results/ }).click();
      await page
        .getByRole("button", { name: "Valid completions", exact: true })
        .click();
      await page
        .getByRole("button", { name: ids[0], exact: true })
        .first()
        .press("Enter");
      const radar = page.locator('.metric-chart[aria-label="Worker radar"]');
      const radarImage = radar.getByRole("img", {
        name: "Selected metrics for " + ids[0],
      });
      if (objectiveCount === 2) {
        await expect(radarImage).toHaveCount(0);
        await expect(
          radar.getByText(/A radar chart needs at least three/),
        ).toBeVisible();
      } else await expect(radarImage).toBeVisible();
      await radar
        .getByRole("checkbox", { name: "energy", exact: true })
        .check();
      await expect(radarImage).toBeVisible();
      await expect(radar.locator(".metric-axis.metric-auxiliary")).toHaveCount(
        1,
      );
      await expect(page.locator(".auxiliary-values")).toContainText("50");
      await radar
        .getByRole("checkbox", { name: "accuracy", exact: true })
        .uncheck();
      await radar
        .getByRole("checkbox", { name: "latency", exact: true })
        .uncheck();
      await expect(radarImage).toHaveCount(0);
      await expect(
        radar.getByText(/A radar chart needs at least three/),
      ).toBeVisible();
      for (const checkbox of await radar.getByRole("checkbox").all())
        await checkbox.uncheck();
      await expect(
        radar.getByText("Select at least one metric to display."),
      ).toBeVisible();
      for (const checkbox of await radar.getByRole("checkbox").all())
        await checkbox.check();
      await page.setViewportSize({ width: 390, height: 844 });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      await page.screenshot({
        path: `/tmp/evoresearch-metrics-${objectiveCount}-mobile.png`,
        fullPage: true,
      });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.getByRole("button", { name: "session", exact: true }).click();
      await expect(
        page.getByText("WORKER EARLIER 0", { exact: true }),
      ).toBeVisible();
      await page
        .getByRole("button", { name: "Retained context", exact: true })
        .click();
      await expect(
        page.getByText("WORKER RETAINED MESSAGE", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText("WORKER EARLIER 0", { exact: true }),
      ).toHaveCount(0);
      await page.getByRole("button", { name: "review", exact: true }).click();
      await page
        .getByText("Reviewer session · review-first", { exact: true })
        .click();
      await expect(
        page.getByText("REVIEWER EARLIER 0", { exact: true }),
      ).toBeVisible();
      await page
        .getByRole("button", { name: "Retained context", exact: true })
        .click();
      await expect(
        page.getByText("REVIEWER RETAINED MESSAGE", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText("REVIEWER EARLIER 0", { exact: true }),
      ).toHaveCount(0);
      await page
        .getByText("Session file and base system prompt", { exact: true })
        .click();
      await expect(
        page.getByText("REVIEWER SYSTEM PROMPT", { exact: true }),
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
        .locator("summary")
        .filter({ hasText: "Worker " + ids[0] })
        .filter({ hasNotText: "run-" })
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
      await expect(
        page.getByText(/Historical state · sequence 1/),
      ).toBeVisible();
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
      await page.getByRole("button", { name: /Load earlier entries/ }).click();
      await expect(
        page.getByText("RESEARCHER EARLIER 0", { exact: true }),
      ).toBeVisible();
      await page
        .getByRole("button", { name: "Retained context", exact: true })
        .click();
      await expect(
        page.getByText("RESEARCHER RETAINED MESSAGE", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText("RESEARCHER EARLIER 0", { exact: true }),
      ).toHaveCount(0);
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
      store.mutate(research.research_id, "researcher_failed", (m) => {
        m.research.researcher_status = "failed";
        m.research.last_error = {
          source: "researcher",
          operation: "run",
          occurred_at: new Date().toISOString(),
          message: "Provider unavailable",
        };
      });
      await page
        .getByRole("button", { name: "↻ Retry Researcher", exact: true })
        .click();
      await expect
        .poll(() => store.getResearch(research.research_id).researcher_status)
        .toBe("refresh_pending");
      expect(store.getResearch(research.research_id).worker_launches).toBe(4);
      expect(store.worker(research.research_id, ids[3]!).status).toBe(
        "running",
      );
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
}
