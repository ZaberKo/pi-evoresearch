import { scrollForEarlierMessages } from "./session-scroll.js";
import { writeSessionFile } from "../support/session-file.js";
import { checkHistoryPlayback } from "./history-playback.js";
import { checkAcceptedCommandRefreshFailure } from "./command-feedback.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { baselineFixture } from "../support/baseline.js";
import { test, expect, type Locator } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../../src/store/index.js";
import { ResearchService } from "../../src/supervisor/service.js";
import { startServer } from "../../src/server/index.js";
import { mergeConfig } from "../../src/config/index.js";
import type {
  Research,
  Worker,
  TaskLimits,
  TaskSpec,
  Evaluation,
} from "../../src/protocol/index.js";
async function setMetricChecked(checkbox: Locator, checked: boolean) {
  if ((await checkbox.isChecked()) !== checked) {
    await checkbox.focus();
    await checkbox.press("Space");
  }
}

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
    const config = mergeConfig({
      dashboard: { port: 0 },
      roles: {
        researcher: { compaction: { reserveTokens: 16384 } },
        reviewer: { thinkingLevel: "off" },
      },
    });
    config.pi_model_defaults = {
      model: "fixture/research-model",
      thinkingLevel: "max",
    };
    config.sources = [
      {
        scope: "project",
        path: join(root, ".pi/evoresearch/config.jsonc"),
        hash: "a".repeat(64),
      },
    ];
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
      supervisor_url: null,
      supervisor_instance_id: "browser-instance",
      supervisor_pid: null,
      supervisor_start_identity: null,
      last_error: null,
    };
    research.research_instructions.content +=
      '\n```python\nprint("measure")\n```\n';
    store.createResearch(research);
    const ids = [
      "aaaaaaaaaaaa",
      "bbbbbbbbbbbb",
      "cccccccccccc",
      "dddddddddddd",
    ];
    let unfinishedWorkerSeq = 0;
    for (let i = 0; i < 4; i++) {
      const worker: Worker = {
        worker_id: ids[i]!,
        research_id: research.research_id,
        parent_worker_id: i === 2 ? ids[0]! : null,
        parent_commit: research.baseline.commit,
        status: i === 3 ? "running" : "completed",
        description:
          "Candidate " +
          i +
          (i === 0
            ? ": Compiled fixed-depth CUDA-graph inference fast path to ≤75% latency"
            : ""),
        assignment: {
          file_path: resolve(resolve(root, "evo-" + ids[i]), "assignment.md"),
          content:
            "# Candidate " +
            i +
            "\nChange the implementation.\n\n" +
            "Preserve the measurement conditions and record the experiment evidence.\n\n".repeat(
              60,
            ),
        },
        worktree_path: root,
        branch: "worker-" + i,
        experiment_path: resolve(root, "evo-" + ids[i]),
        created_at: research.created_at + i * 1000,
        finished_at: i === 3 ? null : research.created_at + 5000 + i * 1000,

        final_commit: i === 3 ? null : research.baseline.commit,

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
      };
      if (i === 0) {
        store.mutate(research.research_id, "worker_running", (m) =>
          store.saveWorker(m, {
            ...worker,
            status: "running",
            result: null,
            final_commit: null,
            finished_at: null,
          }),
        );
        unfinishedWorkerSeq = store.getResearch(
          research.research_id,
        ).state_version;
      }
      store.mutate(research.research_id, "worker_changed", (m) =>
        store.saveWorker(m, worker),
      );
    }
    const nativeSession = (name: string, count = 1) => {
      const path = join(root, name + ".jsonl");
      const entries = [
        {
          type: "custom",
          id: "display",
          parentId: null,
          customType: "evoresearch.session_display",
          data: {
            model: "zai/glm-5.3",
            model_name: "GLM-5.3",
            contextWindow: 1000000,
          },
        },
        {
          type: "thinking_level_change",
          id: "thinking",
          parentId: "display",
          thinkingLevel: "max",
        },
        {
          type: "custom",
          id: "system",
          parentId: "thinking",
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
          type: "message",
          id: "tool-call",
          parentId: "kept",
          message: {
            role: "assistant",
            provider: "zai",
            model: "glm-5.3",
            stopReason: "toolUse",
            usage: {
              input: 11000,
              output: 1000,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 12000,
            },
            content: [
              {
                type: "thinking",
                thinking: "Check progress without rerunning the experiment.",
              },
              {
                type: "text",
                text: "**Inspecting** the background experiment.",
              },
              {
                type: "toolCall",
                id: "background-call",
                name: "background_bash",
                arguments: {
                  command: "python evaluate.py",
                  desc: "Measure the candidate",
                  evaluation: true,
                  wait: 3,
                },
              },
              {
                type: "toolCall",
                id: "read-call",
                name: "read",
                arguments: { path: "/project/missing.log", offset: null },
              },
            ],
          },
        },
        {
          type: "message",
          id: "read-output",
          parentId: "tool-call",
          message: {
            role: "toolResult",
            toolCallId: "read-call",
            toolName: "read",
            isError: true,
            content: [
              { type: "text", text: "File not found: /project/missing.log" },
            ],
          },
        },
        {
          type: "message",
          id: "background-output",
          parentId: "read-output",
          message: {
            role: "toolResult",
            toolCallId: "background-call",
            toolName: "background_bash",
            isError: false,
            content: [
              {
                type: "text",
                text: "Job evaluation-1 is running. Read /project/run-1/execution.log for output.",
              },
            ],
            details: { job_id: "evaluation-1", status: "running" },
          },
        },
        {
          type: "compaction",
          id: "compact",
          parentId: "background-output",
          firstKeptEntryId: "kept",
          summary: name + " SUMMARY",
          tokensBefore: 100,
        },
        {
          type: "message",
          id: "latest-reply",
          parentId: "compact",
          message: {
            role: "assistant",
            provider: "zai",
            model: "glm-5.3",
            content: [{ type: "text", text: "Continuing after compaction." }],
            stopReason: "stop",
            usage: {
              input: 11000,
              output: 1000,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 12000,
            },
          },
        },
      ];
      return { session: writeSessionFile(path, entries) };
    };
    const reviewSession = nativeSession("REVIEWER");
    const workerSession = nativeSession("WORKER");
    const researcherSession = nativeSession("RESEARCHER", 105);
    const review = {
      status: "completed" as const,
      finished_at: Date.now(),
      last_error: null,
      review_id: "review-first",

      reviewer_id: "reviewer-test",
      decision: "approved" as const,
      research_id: research.research_id,
      worker_id: ids[0]!,
      reviewed_commit: research.baseline.commit,

      feedback: "Proposal implemented correctly",
      session: reviewSession.session,
      created_at: Date.now(),
    };
    store.mutate(research.research_id, "review_changed", (m) =>
      store.saveReview(m, review),
    );
    store.mutate(research.research_id, "review_changed", (m) =>
      store.saveReview(m, {
        ...review,
        review_id: "review-second",
        reviewed_commit: "b".repeat(40),
        decision: "changes_requested",
        feedback: "Please revise the new implementation",
        created_at: review.created_at + 1,
      }),
    );
    store.mutate(research.research_id, "session_updated", (m) => {
      m.research.researcher_session = researcherSession.session;
    });
    for (const workerId of [ids[0]!, ids[3]!]) {
      store.mutate(research.research_id, "session_updated", (m) => {
        store.saveWorker(m, {
          ...store.worker(research.research_id, workerId),
          session: workerSession.session,
        });
      });
    }
    store.mutate(research.research_id, "review_changed", (m) => {
      store.saveReview(m, {
        ...review,
        review_id: "review-other-worker",
        reviewer_id: "reviewer-other",
        worker_id: ids[3]!,
      });
    });
    for (let run = 1; run <= 2; run++) {
      const path = join(root, "run-" + run + ".log");
      writeFileSync(path, "EVIDENCE FROM RUN " + run);
      const evaluation: Evaluation = {
        evaluation_id: "evaluation-" + run,
        research_id: research.research_id,
        worker_id: ids[0]!,
        run_number: run,
        output_directory: join(root, "run-" + run),
        code_commit: research.baseline.commit,
        output_commit: null,
        archive_error: null,

        command: "python model.py",
        status: run === 2 ? "failed" : "succeeded",
        created_at: research.created_at + 1000,
        finished_at: research.created_at + (run === 1 ? 61000 : 21000),
        pid: null,
        process_start_identity: null,
        exit_code: run === 2 ? 1 : 0,
        metrics: null,
        log_path: path,

        error: run === 2 ? "Evaluation command failed" : null,
      };
      store.mutate(research.research_id, "evaluation_changed", (m) => {
        store.saveEvaluation(m, evaluation);
      });
    }
    const service = new ResearchService(store, research.research_id);
    const server = await startServer(store, service, {
      webDirectory: resolve("dist/web"),
    });
    const token = server.browserToken!;
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await page.emulateMedia({
        colorScheme: objectiveCount === 2 ? "light" : "dark",
      });
      await page.goto(server.address + "/#token=" + token);
      const themeRoot = page.locator("html");
      await expect(themeRoot).toHaveAttribute(
        "data-theme",
        objectiveCount === 2 ? "light" : "dark",
      );
      if (objectiveCount === 2) {
        await page.emulateMedia({ colorScheme: "dark" });
        await expect(themeRoot).toHaveAttribute("data-theme", "dark");
        await page
          .getByRole("button", { name: "Switch to light theme" })
          .click();
        await page.emulateMedia({ colorScheme: "light" });
        await page.emulateMedia({ colorScheme: "dark" });
        await expect(themeRoot).toHaveAttribute("data-theme", "light");
        await page.reload();
        await expect(themeRoot).toHaveAttribute("data-theme", "light");
        await page
          .getByRole("button", { name: "Switch to dark theme" })
          .click();
      }
      await expect(
        page.getByRole("heading", { name: "Architecture search" }),
      ).toBeVisible();
      await expect(page.getByText("Connected", { exact: true })).toBeVisible();
      await page.getByRole("link", { name: "Settings", exact: false }).click();
      const dashboardSettings = page.locator(".chart-card").filter({
        has: page.getByRole("heading", { name: "Dashboard", exact: true }),
      });
      await expect(dashboardSettings.locator("dd")).toHaveText([
        "127.0.0.1",
        "Automatic",
        server.address,
        "Automatic self-signed",
        "Disabled",
      ]);
      const capturedModel = page.locator(".captured-model");
      await expect(capturedModel.locator("dd")).toHaveText([
        "fixture/research-model",
        "max",
      ]);
      const reviewerModel = page
        .locator(".model-row")
        .filter({ has: page.locator("strong", { hasText: /^reviewer$/ }) })
        .locator(".model-settings");
      await expect(reviewerModel.locator("dd").last()).toHaveText("off");
      await expect(
        reviewerModel.locator("dd").last().locator("small"),
      ).toHaveCount(0);
      const compactionSettings = page.locator(".chart-card").filter({
        has: page.getByRole("heading", {
          name: "Compaction overrides",
          exact: true,
        }),
      });
      await expect(compactionSettings.locator("pre")).toHaveText([
        JSON.stringify({ reserveTokens: 16384 }, null, 2),
        "{}",
        "{}",
      ]);
      await expect(compactionSettings.locator(".json-key")).toHaveText(
        '"reserveTokens"',
      );
      await expect(compactionSettings.locator(".json-number")).toHaveText(
        "16384",
      );
      await expect(compactionSettings).toContainText(
        "Summaries use the resolved model's output limit.",
      );
      await expect(page.locator(".config-fingerprint")).not.toHaveAttribute(
        "open",
      );
      await expect(
        page.getByText(
          "Files and fingerprints captured at research start. Dashboard file changes do not overwrite this snapshot.",
        ),
      ).toBeVisible();
      await page.screenshot({
        path: `/tmp/evoresearch-settings-${objectiveCount}.png`,
        fullPage: true,
      });
      await page.getByRole("link", { name: "Agents", exact: false }).click();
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
      await page.locator(".research-instructions > summary").click();
      const markdown = page.locator(".markdown-document");
      await expect(markdown.locator(".language-yaml")).toBeVisible();
      await expect(markdown.locator(".language-python")).toBeVisible();
      for (const block of await markdown.locator("pre").all()) {
        await expect(block).toHaveCSS("background-color", "rgb(11, 17, 18)");
        await expect(block.locator("code")).toHaveCSS(
          "color",
          "rgb(214, 226, 224)",
        );
      }
      await page.locator(".research-instructions > summary").click();
      if (objectiveCount === 2) {
        await page
          .getByRole("button", { name: "Switch to light theme" })
          .click();
        await page.screenshot({
          path: "/tmp/evoresearch-agents-light-canvas.png",
        });
        await page
          .getByRole("button", { name: "Switch to dark theme" })
          .click();
      }
      await expect(page.locator(".stats")).toBeVisible();
      await expect(
        page.locator(".stat").filter({ hasText: "TOTAL TOKENS" }),
      ).toContainText("cache hit");
      await page.getByRole("link", { name: /Population/ }).click();
      await expect(page.locator(".research-instructions")).toHaveCount(0);
      await expect(page.locator(".stats")).toHaveCount(0);
      if (objectiveCount === 2) {
        await page
          .getByRole("button", { name: "Switch to light theme" })
          .click();
        await page.screenshot({
          path: "/tmp/evoresearch-population-light-canvas.png",
        });
        await page
          .getByRole("button", { name: "Switch to dark theme" })
          .click();
      }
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
        async () =>
          await (
            await fetch("/api/snapshot", {
              headers: {
                Authorization:
                  "Bearer " +
                  sessionStorage.getItem("evoresearch.dashboard-token"),
              },
            })
          ).text(),
      );
      expect(payload).not.toContain("runner_token");
      expect(payload).not.toContain("DO-NOT-EXPOSE");
      const populationCanvas = page.locator(".population-canvas");
      const canvasWidth = (await populationCanvas.boundingBox())!.width;
      await page.locator('.react-flow__node[data-id="baseline"]').click();
      await expect
        .poll(() =>
          page.locator(".detail").evaluate((panel) => {
            const rect = panel.getBoundingClientRect();
            return {
              fixed: getComputedStyle(panel).position === "fixed",
              top: rect.top,
              right: Math.round(rect.right),
              bottom: Math.round(rect.bottom),
            };
          }),
        )
        .toEqual({ fixed: true, top: 0, right: 1440, bottom: 1000 });
      expect((await populationCanvas.boundingBox())!.width).toBe(canvasWidth);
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
      await expect(
        page.locator(".detail").getByRole("group", { name: "Chart metrics" }),
      ).toHaveCount(0);
      const baselineEnergy = page
        .locator(".detail .metric-values")
        .getByRole("checkbox", {
          name: "energy",
          exact: true,
        });
      await baselineEnergy.focus();
      await baselineEnergy.press("Space");
      await expect(baselineEnergy).toBeChecked();
      await baselineEnergy.press("Space");
      await expect(baselineEnergy).not.toBeChecked();
      // Clicking the value selects the entire metric row, not only its checkbox.
      await page
        .locator(".detail .auxiliary-values")
        .getByText("500", { exact: true })
        .click();
      await expect(
        page.locator(".detail .metric-values").getByRole("checkbox", {
          name: "energy",
          exact: true,
        }),
      ).toBeChecked();
      for (const radius of await baselineRadar
        .locator('svg[role="img"] circle')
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
      await page.getByRole("link", { name: /Results/ }).click();
      await expect(page.locator(".research-instructions")).toHaveCount(0);
      await expect(page.locator(".stats")).toHaveCount(0);
      const progress = page.getByRole("img", {
        name: "accuracy measured results and historical best",
        exact: true,
      });
      const baselineMark = progress.locator(
        'circle[aria-label="baseline accuracy 0"]',
      );
      const plotLeft = (await progress
        .locator(".result-plot-surface")
        .getAttribute("x"))!;
      await expect(baselineMark).toHaveAttribute("cx", plotLeft);
      await expect(progress.locator("circle")).toHaveCount(4);
      await page
        .getByRole("button", { name: "Measured workers", exact: true })
        .click();
      await expect(progress.locator(".axis-label title").last()).toHaveText(
        "3",
      );
      await expect(baselineMark).toHaveAttribute("cx", plotLeft);

      const coordinates = page.locator(
        '.metric-chart[aria-label="Frontier coordinates"]',
      );
      const scatter = page.locator(".frontier-plot");
      const memory = page.getByRole("checkbox", {
        name: "memory",
        exact: true,
      });
      if (objectiveCount === 3) {
        await expect(scatter).toHaveCount(0);
        await expect(coordinates.getByRole("img")).toBeVisible();
        await expect(
          coordinates.getByRole("button", { name: "Navigate" }),
        ).toHaveAttribute("aria-pressed", "true");
        await expect(coordinates.locator(".metric-axis")).toHaveCount(3);
        await expect(coordinates.locator(".axis-label").first()).toHaveCSS(
          "font-size",
          "12px",
        );
        await memory.uncheck();
      }
      await expect(coordinates).toHaveCount(0);
      await expect(scatter.locator(".frontier-curve")).toHaveCount(1);
      expect(
        new Set(
          await scatter
            .locator("circle")
            .evaluateAll((nodes) => nodes.map((n) => n.getAttribute("r"))),
        ).size,
      ).toBe(1);
      await expect
        .poll(() =>
          scatter.evaluate(
            (svg: SVGSVGElement) =>
              svg.getBoundingClientRect().width / svg.viewBox.baseVal.width,
          ),
        )
        .toBeCloseTo(1, 1);
      await expect(scatter.locator(".axis-label").first()).toHaveCSS(
        "font-size",
        "12px",
      );
      await expect(scatter.locator(".frontier-tick")).toHaveCount(6);
      await scatter.getByRole("button", { name: ids[0], exact: true }).hover();
      const preview = page.getByRole("region", { name: "Result summary" });
      await expect(preview).toContainText("Candidate 0");
      await preview.hover();
      await page.waitForTimeout(300);
      await expect(preview).toBeVisible();
      const point = scatter.getByRole("button", { name: ids[0], exact: true });
      await point.click();
      await expect(preview).toBeVisible();
      expect(
        await preview.evaluate(
          (element) =>
            element
              .getAnimations()
              .filter((animation) => animation.playState === "running").length,
        ),
      ).toBe(0);
      await page.screenshot({
        path: `/tmp/evoresearch-preview-row-${objectiveCount}.png`,
      });
      for (const row of await preview.locator(".preview-metric").all()) {
        const { label, value } = await row.evaluate((element) => ({
          label: element.querySelector("dt")!.getBoundingClientRect().toJSON(),
          value: element.querySelector("dd")!.getBoundingClientRect().toJSON(),
        }));
        expect(value.x).toBeGreaterThan(label.x + label.width - 1);
        expect(Math.abs(value.y - label.y)).toBeLessThan(5);
      }
      await expect(
        scatter.locator(".metric-label.metric-primary").first(),
      ).toContainText("↑");
      await page.screenshot({
        path: `/tmp/evoresearch-hover-${objectiveCount}.png`,
      });
      await expect(
        page.getByRole("heading", { name: "Metric progress" }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(preview).not.toBeVisible();
      if (objectiveCount === 3) await memory.check();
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
        page.getByText("Select at least one metric above.", { exact: true }),
      ).toBeVisible();
      await expect(scatter).toHaveCount(0);
      await expect(
        page.getByText(
          "Select a metric with a min/max direction to rank results.",
          { exact: true },
        ),
      ).toHaveCount(1);
      await primaryAxes
        .getByRole("checkbox", { name: "accuracy", exact: true })
        .check();
      await expect(coordinates).toHaveCount(0);
      await expect(page.locator(".frontier-card")).toContainText(
        "1 on frontier",
      );
      await expect(scatter.locator(".frontier-point")).toHaveAttribute(
        "data-candidate-id",
        ids[2]!,
      );
      const grid = page.locator(".chart-grid");
      const charts = grid.locator(".chart-card");
      await expect(charts).toHaveCount(1);
      expect((await charts.boundingBox())!.width).toBeCloseTo(
        (await grid.boundingBox())!.width,
      );
      expect(await scatter.innerHTML()).not.toMatch(/NaN|Infinity/);
      await auxiliaryAxes
        .getByRole("checkbox", { name: "energy", exact: true })
        .check();
      await expect(coordinates).toHaveCount(0);
      await expect(charts).toHaveCount(2);
      for (const selector of [
        ".chart-heading .metric-auxiliary",
        ".frontier-plot .metric-auxiliary",
      ]) {
        const label = page.locator(selector).first();
        await expect(label).toHaveCSS("color", "rgb(196, 163, 255)");
      }
      for (const selector of [
        ".chart-heading .metric-primary",
        ".frontier-plot .metric-primary",
      ]) {
        await expect(page.locator(selector).first()).toHaveCSS(
          "color",
          "rgb(112, 229, 187)",
        );
      }
      await scatter.getByRole("button", { name: ids[0], exact: true }).hover();
      await expect(preview.locator(".metric-kind")).toHaveText([
        "Primary",
        "Aux",
      ]);
      await page.screenshot({
        path: `/tmp/evoresearch-metric-preview-${objectiveCount}.png`,
      });
      await page.keyboard.press("Escape");
      await expect(
        page.getByRole("img", { name: "energy measured results", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("img", { name: "accuracy versus energy", exact: true }),
      ).toBeVisible();
      await expect(scatter.locator(".frontier-curve")).toHaveCount(0);
      await expect(page.locator(".frontier-card")).toContainText(
        "1 on frontier",
      );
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
      await expect(coordinates.locator(".metric-axis")).toHaveCount(
        objectiveCount + 1,
      );
      await expect(
        coordinates
          .locator(".metric-axis.metric-auxiliary .axis-label")
          .first(),
      ).toHaveCSS("color", "rgb(196, 163, 255)");
      await expect(
        coordinates.getByText(/Missing or nonnumeric observations leave gaps/),
      ).toBeVisible();
      await coordinates
        .getByRole("button", { name: ids[2], exact: true })
        .press("Enter");
      await expect(
        page.getByRole("region", { name: "Result summary" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Open Worker details" }),
      ).toBeFocused();
      await page.keyboard.press("Enter");
      const incompleteRadar = page.locator(
        '.metric-chart[aria-label="Worker radar"]',
      );
      // A missing value keeps the shared axis selected; it produces a gap.
      await expect(
        page.locator(".detail .metric-values").getByRole("checkbox", {
          name: "energy",
          exact: true,
        }),
      ).toBeChecked();
      await expect(
        incompleteRadar.getByText(
          /Missing or nonnumeric observations leave gaps/,
        ),
      ).toBeVisible();
      await expect(
        incompleteRadar.locator('svg[role="img"] circle'),
      ).toHaveCount(objectiveCount);
      await expect(
        incompleteRadar.locator('svg[role="img"] path'),
      ).toHaveCSS("fill", "none");
      expect(
        await incompleteRadar.locator('svg[role="img"] path').getAttribute("d"),
      ).not.toContain("Z");
      await page
        .getByRole("button", { name: "Close details", exact: true })
        .click();
      await page.getByRole("link", { name: /Results/ }).click();
      await page
        .getByRole("button", { name: "Measured workers", exact: true })
        .click();
      await page
        .getByRole("button", { name: ids[0], exact: true })
        .first()
        .press("Enter");
      await page.getByRole("button", { name: "Open Worker details" }).click();
      const radar = page.locator('.metric-chart[aria-label="Worker radar"]');
      const radarImage = radar.getByRole("img", {
        name: "Selected metrics for " + ids[0],
      });
      // Population's choices survive closing details and visiting Results.
      await expect(
        page.locator(".detail .metric-values").getByRole("checkbox", {
          name: "energy",
          exact: true,
        }),
      ).toBeChecked();
      await expect(radarImage).toBeVisible();
      await setMetricChecked(
        page.locator(".detail .metric-values").getByRole("checkbox", {
          name: "energy",
          exact: true,
        }),
        false,
      );
      if (objectiveCount === 2) {
        await expect(radarImage).toHaveCount(0);
        await expect(
          radar.getByText(/A radar chart needs at least three/),
        ).toBeVisible();
      } else await expect(radarImage).toBeVisible();
      await setMetricChecked(
        page
          .locator(".detail .metric-values")
          .getByRole("checkbox", { name: "energy", exact: true }),
        true,
      );
      await expect(radarImage).toBeVisible();
      await expect(radar.locator(".metric-axis.metric-auxiliary")).toHaveCount(
        1,
      );
      await expect(page.locator(".auxiliary-values")).toContainText("50");
      await setMetricChecked(
        page
          .locator(".detail .metric-values")
          .getByRole("checkbox", { name: "accuracy", exact: true }),
        false,
      );
      await setMetricChecked(
        page
          .locator(".detail .metric-values")
          .getByRole("checkbox", { name: "latency", exact: true }),
        false,
      );
      await expect(radarImage).toHaveCount(0);
      await expect(
        radar.getByText(/A radar chart needs at least three/),
      ).toBeVisible();
      for (const checkbox of await page
        .locator(".detail .metric-values")
        .getByRole("checkbox")
        .all())
        await setMetricChecked(checkbox, false);
      await expect(
        radar.getByText("Select at least one metric to display."),
      ).toBeVisible();
      for (const checkbox of await page
        .locator(".detail .metric-values")
        .getByRole("checkbox")
        .all())
        await setMetricChecked(checkbox, true);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect
        .poll(() =>
          page.locator(".detail").evaluate((panel) => {
            const rect = panel.getBoundingClientRect();
            return { left: rect.left, width: rect.width, height: rect.height };
          }),
        )
        .toEqual({ left: 0, width: 390, height: 844 });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      await page.locator(".detail-heading h2").click();
      await page.locator(".detail .primary-values").scrollIntoViewIfNeeded();
      expect(
        await page.locator(".detail .metric-values").evaluateAll((groups) =>
          groups.every((group) => {
            const bounds = group.getBoundingClientRect();
            return [...group.children].every((row) => {
              const rect = row.getBoundingClientRect();
              return (
                Math.abs(rect.left - bounds.left - 1) < 1 &&
                Math.abs(rect.right - bounds.right + 1) < 1
              );
            });
          }),
        ),
      ).toBe(true);
      await page.screenshot({
        path: `/tmp/evoresearch-metrics-${objectiveCount}-mobile.png`,
        fullPage: true,
      });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.screenshot({
        path: `/tmp/evoresearch-metric-rows-${objectiveCount}-desktop.png`,
      });
      // Long assignments must scroll inside the body without shrinking the tabs.
      const detail = page.locator(".detail");
      await expect(
        detail.getByRole("button", { name: "View Reviewer history" }),
      ).toHaveCount(0);
      const sections = detail.getByRole("group", {
        name: "Worker sections",
      });
      for (const height of [1000, 720]) {
        await page.setViewportSize({ width: 1440, height });
        await sections
          .getByRole("button", { name: "Assignment", exact: true })
          .click();
        await expect(detail.locator(".markdown-document")).toContainText(
          "Preserve the measurement conditions",
        );
        const layout = await detail.evaluate((panel) => {
          const header = panel
            .querySelector(".detail-header")!
            .getBoundingClientRect();
          const tabs = panel
            .querySelector(".detail-tabs")!
            .getBoundingClientRect();
          const body = panel.querySelector(".detail-body")!;
          const bodyRect = body.getBoundingClientRect();
          const footer = panel
            .querySelector(".detail-footer")!
            .getBoundingClientRect();
          const buttons = [...panel.querySelectorAll(".detail-tabs button")];
          return {
            headerAboveTabs: header.bottom <= tabs.top + 1,
            tabsAboveBody: tabs.bottom <= bodyRect.top + 1,
            bodyAboveFooter: bodyRect.bottom <= footer.top + 1,
            buttonsFit: buttons.every((button) => {
              const bounds = button.getBoundingClientRect();
              return bounds.top >= tabs.top && bounds.bottom <= tabs.bottom;
            }),
            bodyScrolls: body.scrollHeight > body.clientHeight,
          };
        });
        expect(layout).toEqual({
          headerAboveTabs: true,
          tabsAboveBody: true,
          bodyAboveFooter: true,
          buttonsFit: true,
          bodyScrolls: true,
        });
        if (height === 720 && objectiveCount === 2)
          await page.screenshot({
            path: "/tmp/evoresearch-population-drawer.png",
          });
        await detail.locator(".detail-body").evaluate((body) => {
          body.scrollTop = body.scrollHeight;
        });
        await sections
          .getByRole("button", { name: "Metrics", exact: true })
          .click();
        await expect(
          sections.getByRole("button", { name: "Metrics", exact: true }),
        ).toHaveAttribute("aria-pressed", "true");
      }
      await page.setViewportSize({ width: 1440, height: 1000 });
      // This display fixture has no Git evidence commit; supply the recorded JSON text.
      const resultText = JSON.stringify(
        {
          selected_runs: [1],
          primary: { accuracy: 0.800000000000001, latency: 10 },
          auxiliary: { notes: "Measured", valid: true, missing: null },
        },
        null,
        2,
      );
      await page.route("**/api/artifact?*", async (route) => {
        if (
          new URL(route.request().url()).searchParams.get("kind") !== "result"
        )
          return route.fallback();
        await route.fulfill({ json: { text: resultText } });
      });
      await sections
        .getByRole("button", { name: "Result", exact: true })
        .click();
      const times = detail.getByRole("region", { name: "Run time totals" });
      await expect(times).toContainText("1m 0s");
      await expect(times).toContainText("1m 20s");
      await expect(detail.locator(".detail-context")).toContainText(
        "Final commit",
      );
      expect(
        (await detail.locator(".detail-context").boundingBox())!.y,
      ).toBeLessThan((await sections.boundingBox())!.y);
      await expect(
        detail.locator(".detail-body .candidate-identity"),
      ).toHaveCount(0);
      await expect(detail.locator(".artifact")).toHaveText(resultText);
      await expect(detail.locator(".artifact .json-key").first()).toBeVisible();
      await expect(
        detail.locator(".artifact .json-number").first(),
      ).toBeVisible();
      if (objectiveCount === 2) {
        await page.screenshot({ path: "/tmp/evoresearch-json-dark.png" });
        await times.screenshot({
          path: "/tmp/evoresearch-run-time-cards-dark.png",
        });
        await page.setViewportSize({ width: 390, height: 844 });
        await times.screenshot({
          path: "/tmp/evoresearch-run-time-cards-mobile.png",
        });
        await page.setViewportSize({ width: 1440, height: 1000 });
        await page.evaluate(() =>
          (
            document.querySelector(
              '[aria-label="Switch to light theme"]',
            ) as HTMLButtonElement
          ).click(),
        );
        await expect(page.locator("html")).toHaveAttribute(
          "data-theme",
          "light",
        );
        await page.screenshot({ path: "/tmp/evoresearch-json-light.png" });
        await times.screenshot({
          path: "/tmp/evoresearch-run-time-cards-light.png",
          animations: "disabled",
        });
        await page.evaluate(() =>
          (
            document.querySelector(
              '[aria-label="Switch to dark theme"]',
            ) as HTMLButtonElement
          ).click(),
        );
      }
      const timeline = page.getByRole("slider", {
        name: "History event sequence",
      });
      await timeline.fill(String(unfinishedWorkerSeq));
      await expect(
        sections.getByRole("button", { name: "Result", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(
        sections.getByRole("button", { name: "Metrics", exact: true }),
      ).toHaveAttribute("aria-pressed", "false");
      await expect(
        detail.getByText("No result at this point.", { exact: true }),
      ).toBeVisible();
      await expect(detail.locator(".artifact")).toHaveCount(0);
      await expect(times).toHaveCount(0);
      if (objectiveCount === 2)
        await detail.screenshot({ path: "/tmp/evoresearch-empty-result.png" });
      await page
        .getByRole("button", { name: "Return to current state" })
        .click();
      await expect(
        sections.getByRole("button", { name: "Result", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(times).toContainText("1m 20s");
      await page.keyboard.press("Escape");
      await expect(detail).toHaveCount(0);
      await page.unroute("**/api/artifact?*");
      await expect(page).not.toHaveURL(/worker=/);
      await populationCanvas
        .locator(`.react-flow__node[data-id="${ids[0]}"]`)
        .click();
      await expect(
        page
          .locator(".detail")
          .getByRole("button", { name: /^(diff|review|session)$/ }),
      ).toHaveCount(0);
      await page
        .getByRole("button", { name: "View Worker conversation" })
        .click();
      await expect(
        page.getByText("WORKER RETAINED MESSAGE", { exact: true }),
      ).toBeVisible();
      await expect(page.getByLabel("Agent session status")).toContainText(
        "GLM-5.3",
      );
      await expect(page.getByLabel("Agent session status")).toContainText(
        "think:max",
      );
      await expect(page.getByLabel("Agent session status")).toContainText(
        "12.0k/1.0M (1%)",
      );
      await page.screenshot({
        path: `/tmp/evoresearch-session-status-${objectiveCount}.png`,
      });
      await expect(page.getByLabel("Agent session status")).toContainText(
        "TPS: —",
      );
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.getByLabel("Agent session status")).toBeVisible();
      await expect(page.locator(".session-statusline .badge")).toHaveCount(0);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      await page.setViewportSize({ width: 1440, height: 1000 });
      await expect(page.locator(".session-view .json-key")).toHaveCount(0);
      const tools = page.locator(".session-tool");
      await expect(tools).toHaveCount(2);
      const backgroundTool = tools.filter({
        has: page.locator(".session-tool-name", { hasText: "background_bash" }),
      });
      await expect(backgroundTool.locator(".session-tool-status")).toHaveText(
        "Returned",
      );
      await expect(backgroundTool.locator("summary").first()).toContainText(
        "python evaluate.py",
      );
      await expect(page.locator(".session-thinking")).not.toHaveAttribute(
        "open",
      );
      await backgroundTool.locator("summary").first().click();
      await expect(backgroundTool.getByLabel("Tool input")).toContainText(
        '"wait": 3',
      );
      await expect(backgroundTool.getByLabel("Tool output")).toContainText(
        "Job evaluation-1 is running",
      );
      await expect(
        tools
          .filter({
            has: page.locator(".session-tool-name", { hasText: /^read$/ }),
          })
          .locator(".session-tool-status"),
      ).toHaveText("Error");
      await expect(
        page
          .locator(".session-entry.assistant")
          .filter({ hasText: "background_bash" }),
      ).toHaveCount(0);
      let repeatedSessionReads = 0;
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (
          url.pathname === "/api/session-log" &&
          url.searchParams.get("target") === ids[0]
        )
          repeatedSessionReads++;
      });
      const { seq } = store.mutate(
        research.research_id,
        "research_changed",
        (m) => {
          m.research.researcher_refresh_count += 1;
        },
      );
      await expect(
        page.getByRole("slider", { name: "History event sequence" }),
      ).toHaveAttribute("max", String(seq));
      expect(repeatedSessionReads).toBe(0);
      await expect(page.locator(".session-view")).toHaveAttribute(
        "aria-busy",
        "false",
      );
      await expect(backgroundTool.locator("details").first()).toHaveAttribute(
        "open",
      );
      await backgroundTool.evaluate((element) => {
        const log = element.closest(".session-log")!;
        log.scrollTop +=
          element.getBoundingClientRect().top - log.getBoundingClientRect().top;
      });
      await page.setViewportSize({ width: 390, height: 844 });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      await page.screenshot({
        path: `/tmp/evoresearch-session-tools-${objectiveCount}-mobile.png`,
        fullPage: true,
      });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.screenshot({
        path: `/tmp/evoresearch-session-tools-${objectiveCount}.png`,
        fullPage: true,
      });
      await page
        .getByRole("button", { name: "Full History", exact: true })
        .click();
      await expect(
        page.getByText("WORKER EARLIER 0", { exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "View Reviewer history" }).click();
      await expect(
        page.getByText("REVIEWER RETAINED MESSAGE", { exact: true }),
      ).toBeVisible();
      await expect(page.locator(".review-round-details")).toContainText(
        "bbbbbbbbbbbb",
      );
      await expect(page.locator(".review-round-details")).toContainText(
        "Changes requested",
      );
      await expect(
        page.getByLabel("Review round", { exact: true }).locator("option"),
      ).toHaveCount(3);
      await expect(
        page.getByRole("heading", {
          name: "Reviewer · reviewer-test",
          exact: true,
        }),
      ).toBeVisible();
      await expect(page.locator(".review-worker-link")).toHaveText(ids[0]!);
      await page.locator(".agent-context-drawer .review > summary").click();
      await page.screenshot({
        path: `/tmp/evoresearch-reviewer-${objectiveCount}-desktop.png`,
      });
      await page.setViewportSize({ width: 390, height: 844 });
      expect(
        await page
          .locator(".agent-context-drawer")
          .evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      await page.screenshot({
        path: `/tmp/evoresearch-reviewer-${objectiveCount}-mobile.png`,
      });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page
        .getByLabel("Review round", { exact: true })
        .selectOption("review:review-first");
      await expect(
        page.locator(".agent-context-drawer .review"),
      ).not.toHaveAttribute("open");
      await expect(page.locator(".review-round-details")).toContainText(
        research.baseline.commit.slice(0, 12),
      );
      await expect(page.locator(".review-round-details")).toContainText(
        "Approved",
      );
      await page
        .getByRole("button", { name: "Full History", exact: true })
        .click();
      await expect(
        page.getByText("REVIEWER EARLIER 0", { exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Context", exact: true }).click();
      await expect(
        page.getByText("REVIEWER EARLIER 0", { exact: true }),
      ).toHaveCount(0);
      await page.getByText("System prompt", { exact: true }).click();
      await expect(
        page.getByText("REVIEWER SYSTEM PROMPT", { exact: true }),
      ).toBeVisible();
      await expect(
        page.locator(".agent-system-prompt .session-info"),
      ).toContainText("REVIEWER SYSTEM PROMPT");
      await expect(page.locator(".session-log .session-info")).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Compact context", exact: true }),
      ).toHaveCount(0);
      await page
        .getByRole("button", { name: "Close Agent conversation" })
        .click();
      await page.getByRole("link", { name: /Population/ }).click();
      await page.locator(`.react-flow__node[data-id="${ids[0]}"]`).click();
      await page.getByRole("button", { name: "Runs", exact: true }).click();
      const run1 = page.getByRole("article", { name: "run-1", exact: true });
      const run2 = page.getByRole("article", { name: "run-2", exact: true });
      await expect(run1).toContainText("1m 0s");
      await expect(run2).toContainText("20s");
      await expect(run2).toContainText("failed");
      await expect(
        page.getByRole("button", { name: /View run-.* log/ }),
      ).toHaveCount(0);
      await expect(
        page.getByText("EVIDENCE FROM RUN 1", { exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByText("EVIDENCE FROM RUN 2", { exact: true }),
      ).toHaveCount(0);
      await run1.locator("summary").click();
      await expect(
        run1.getByText("EVIDENCE FROM RUN 1", { exact: true }),
      ).toBeVisible();
      await run2.locator("summary").click();
      await expect(
        run2.getByText("EVIDENCE FROM RUN 2", { exact: true }),
      ).toBeVisible();
      await expect(
        run1.getByText("EVIDENCE FROM RUN 1", { exact: true }),
      ).toBeVisible();
      if (objectiveCount === 2)
        await page.screenshot({ path: "/tmp/evoresearch-worker-runs.png" });
      await run1.locator("summary").click();
      await expect(run1.locator(".artifact")).toHaveCount(0);
      await expect(
        run2.getByText("EVIDENCE FROM RUN 2", { exact: true }),
      ).toBeVisible();
      await page
        .getByRole("link", { name: /Activity/, exact: false })
        .first()
        .click();
      await expect(
        page.getByRole("heading", { name: "Implementation reviews" }),
      ).toBeVisible();
      await page
        .locator("details.review")
        .filter({ hasText: "Reviewer reviewer-test · approved" })
        .locator("summary")
        .click();
      await page
        .getByRole("button", {
          name: "View Reviewer conversation and feedback",
        })
        .click();
      await page.locator(".agent-context-drawer .review > summary").click();
      await expect(
        page.getByText("Proposal implemented correctly", { exact: true }),
      ).toBeVisible();
      await page
        .getByRole("button", { name: "Close Agent conversation" })
        .click();
      await page
        .getByRole("link", { name: /Activity/ })
        .first()
        .click();
      await page
        .getByText("Worker " + ids[0] + " · run-1 · succeeded", { exact: true })
        .click();
      await expect(
        page
          .locator("details[open]")
          .getByText("Execution evaluation-1", { exact: true }),
      ).toBeVisible();
      await page
        .getByRole("link", { name: /Population/, exact: false })
        .first()
        .click();
      await page.screenshot({
        path: "/tmp/evoresearch-dashboard.png",
        fullPage: true,
      });
      const historyBar = page.getByRole("group", { name: "Recorded history" });
      await expect(historyBar).toBeInViewport();
      await expect(historyBar).toContainText("Live");
      const readout = historyBar.locator(".history-bar-seq");
      const historyRequests: number[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname === "/api/snapshot" && url.searchParams.has("as_of"))
          historyRequests.push(Number(url.searchParams.get("as_of")));
      });
      const slider = page.getByRole("slider", {
        name: "History event sequence",
      });
      const liveTrackBounds = new Map<number, unknown>();
      const captureHistoryBar = async (mode: "live" | "history") => {
        if (objectiveCount !== 2) return;
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: 1000 });
          for (const theme of ["light", "dark"]) {
            await page
              .getByRole("button", { name: `Switch to ${theme} theme` })
              .evaluate((button: HTMLButtonElement) => button.click());
            await expect(page.locator("html")).toHaveAttribute(
              "data-theme",
              theme,
            );
            await historyBar.screenshot({
              animations: "disabled",
              path: `/tmp/history-bar-${mode}-${theme}-${width}.png`,
            });
            const track = await slider.boundingBox();
            expect(track!.width).toBeGreaterThanOrEqual(80);
            if (mode === "history")
              expect(track).toEqual(liveTrackBounds.get(width));
            if (mode === "live") {
              liveTrackBounds.set(width, track);
              await expect(
                historyBar.getByRole("button", {
                  name: "Play recorded history",
                }),
              ).toBeDisabled();
              await expect(
                historyBar.getByRole("button", { name: "Playback speed" }),
              ).toBeDisabled();
              expect((await historyBar.boundingBox())!.height).toBe(56);
            }
          }
        }
        await page.setViewportSize({ width: 1440, height: 1000 });
      };
      await expect(historyBar.locator(".history-bar-caption")).toHaveText(
        "Event",
      );
      await captureHistoryBar("live");
      await slider.fill("1");
      await expect(historyBar).toContainText(/Historical state · sequence 1\b/);
      await expect(readout).toHaveText(/^1\/\d+$/);
      await expect(historyBar.locator(".history-bar-caption")).toHaveText(
        "Event",
      );
      await captureHistoryBar("history");
      await expect(page.locator(".workspace-content")).toBeVisible();
      await expect(
        page.getByRole("button", { name: /Pause/ }).first(),
      ).toBeDisabled();
      await expect(
        page.locator(`.react-flow__node[data-id="${ids[0]}"]`),
      ).toHaveCount(0);
      await slider.fill("2");
      await expect(slider).toHaveValue("2");
      await expect(historyBar).toContainText(/Historical state · sequence 2\b/);
      await expect(readout).toHaveText(/^2\/\d+$/);
      expect(historyRequests).toEqual([1, 2]);
      await page
        .getByRole("link", { name: /Activity/ })
        .first()
        .click();
      await expect(historyBar).toBeInViewport();
      await expect(slider).toHaveValue("2");
      await page.getByRole("link", { name: /Population/ }).click();
      const replayEnd = Number(await slider.getAttribute("max"));
      await slider.fill(String(replayEnd - 2));
      await expect(historyBar).toContainText(
        `Historical state · sequence ${replayEnd - 2} ·`,
      );
      const speedButton = historyBar.getByRole("button", {
        name: "Playback speed",
      });
      await expect(speedButton).toHaveAttribute(
        "title",
        "Playback speed: 50 events/s",
      );
      await speedButton.click();
      const speedSlider = historyBar.getByRole("slider", {
        name: "Events per second",
      });
      await expect(speedSlider).toHaveAttribute("min", "1");
      await expect(speedSlider).toHaveAttribute("max", "100");
      await expect(speedSlider).toHaveAttribute("step", "1");
      // Keep the pause interaction observable even with a short replay.
      await speedSlider.fill("1");
      await page.keyboard.press("Escape");
      await historyBar
        .getByRole("button", { name: "Play recorded history" })
        .click();
      await expect(
        historyBar.getByRole("button", { name: "Pause replay" }),
      ).toBeVisible();
      await historyBar.getByRole("button", { name: "Pause replay" }).click();
      await expect(
        historyBar.getByRole("button", { name: "Play recorded history" }),
      ).toBeEnabled();
      await expect(
        historyBar.getByRole("button", { name: "Previous event" }),
      ).toHaveCount(0);
      await expect(
        historyBar.getByRole("button", { name: "Next event" }),
      ).toHaveCount(0);
      await speedButton.click();
      await speedSlider.fill("100");
      await expect(speedButton).toHaveAttribute(
        "title",
        "Playback speed: 100 events/s",
      );
      await page.screenshot({
        path: `/tmp/evoresearch-replay-speed-${objectiveCount}.png`,
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(speedSlider).toBeInViewport();
      expect(
        await page.locator(".history-bar-speed-panel").evaluate((panel) => {
          const rect = panel.getBoundingClientRect();
          return rect.left >= 0 && rect.right <= window.innerWidth;
        }),
      ).toBe(true);
      if (objectiveCount === 2)
        await page.screenshot({
          path: "/tmp/evoresearch-replay-speed-mobile.png",
        });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.keyboard.press("Escape");
      await expect(speedSlider).toHaveCount(0);
      await speedButton.click();
      await speedSlider.fill("50");
      await page.keyboard.press("Escape");
      // A newly recorded event must not move the endpoint of a running replay.
      await historyBar
        .getByRole("button", { name: "Play recorded history" })
        .click();
      store.mutate(research.research_id, "researcher_activity", (m) => {
        m.research.researcher_status =
          m.research.researcher_status === "idle" ? "running" : "idle";
      });
      await expect(slider).toHaveValue(String(replayEnd));
      await expect(historyBar).toContainText(
        `Historical state · sequence ${replayEnd} ·`,
      );
      await expect(
        historyBar.getByRole("button", { name: "Pause replay" }),
      ).toHaveCount(0);
      await expect(
        historyBar.getByRole("button", { name: "Return to current state" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Pause", exact: true }).first(),
      ).toBeDisabled();
      await page.screenshot({
        path: `/tmp/evoresearch-history-replay-${objectiveCount}.png`,
      });
      // Wait for the live notification above before starting a separate replay.
      await expect(slider).toHaveAttribute("max", String(replayEnd + 1));
      if (objectiveCount === 2) await checkHistoryPlayback(page);
      await page
        .getByRole("button", { name: "Return to current state", exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: /Pause/ }).first(),
      ).toBeEnabled();
      await page
        .getByRole("link", { name: /Agents/, exact: false })
        .first()
        .click();
      const roster = page.getByLabel("Agent delegation canvas");
      await expect(roster.locator(".react-flow__node")).toHaveCount(2);
      await roster.locator(`.react-flow__node[data-id="${ids[3]}"]`).click();
      await expect(
        page.getByText("WORKER RETAINED MESSAGE", { exact: true }),
      ).toBeVisible();
      await expect(page.getByLabel("Message Researcher")).toHaveCount(0);
      store.mutate(research.research_id, "worker_changed", (m) => {
        const worker = store.worker(research.research_id, ids[3]!);
        worker.status = "reviewing";
        store.saveWorker(m, worker);
      });
      await page
        .getByRole("button", { name: "Close Agent conversation" })
        .click();
      await roster
        .locator(`.react-flow__node[data-id="reviewer:${ids[3]}"]`)
        .click();
      await expect(
        page.getByText("REVIEWER RETAINED MESSAGE", { exact: true }),
      ).toBeVisible();
      await expect(page.getByLabel("Message Researcher")).toHaveCount(0);
      await page.screenshot({
        path: `/tmp/evoresearch-agents-${objectiveCount}.png`,
        fullPage: true,
      });
      store.mutate(research.research_id, "worker_changed", (m) => {
        const worker = store.worker(research.research_id, ids[3]!);
        worker.status = "running";
        store.saveWorker(m, worker);
      });
      // The open session keeps its saved branch visible after the review finishes.
      await expect(
        roster.locator(`.react-flow__node[data-id="reviewer:${ids[3]}"]`),
      ).toHaveCount(1);
      await expect(
        page.getByText("REVIEWER RETAINED MESSAGE", { exact: true }),
      ).toBeVisible();
      await page
        .getByRole("button", { name: "Close Agent conversation" })
        .click();
      await expect(
        roster.locator(`.react-flow__node[data-id="reviewer:${ids[3]}"]`),
      ).toHaveCount(0);
      await page.getByRole("checkbox", { name: "Show saved Agents" }).check();
      await expect(
        roster.locator(`.react-flow__node[data-id="${ids[0]}"]`),
      ).toHaveCount(1);
      await expect
        .poll(() =>
          roster.evaluate((canvas) => {
            const bounds = canvas.getBoundingClientRect();
            return [...canvas.querySelectorAll(".react-flow__node")].every(
              (node) => {
                const rect = node.getBoundingClientRect();
                return (
                  rect.left >= bounds.left &&
                  rect.right <= bounds.right &&
                  rect.top >= bounds.top &&
                  rect.bottom <= bounds.bottom
                );
              },
            );
          }),
        )
        .toBe(true);
      await page.screenshot({
        path: `/tmp/evoresearch-agents-canvas-${objectiveCount}.png`,
      });
      await roster
        .locator('.react-flow__node[data-id="researcher"]')
        .press("Enter");
      await page
        .getByRole("button", { name: "Full History", exact: true })
        .click();
      await scrollForEarlierMessages(page);
      await expect(
        page.getByText("RESEARCHER EARLIER 0", { exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Context", exact: true }).click();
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
      await expect(page.getByLabel("Message Researcher")).toHaveValue("");
      await checkAcceptedCommandRefreshFailure(page);
      await page
        .getByRole("button", { name: "Close Agent conversation" })
        .click();
      store.mutate(research.research_id, "researcher_failed", (m) => {
        m.research.status = "paused";
        m.research.pause_reason = "researcher_error";
        m.research.researcher_status = "failed";
        m.research.last_error = {
          source: "researcher",
          operation: "run",
          occurred_at: new Date().toISOString(),
          message: "Provider unavailable",
        };
      });
      await page.getByRole("button", { name: "Resume", exact: true }).click();
      await expect
        .poll(() => store.getResearch(research.research_id).researcher_status)
        .toBe("starting");
      await expect(
        page.getByRole("button", { name: "Pause", exact: true }),
      ).toBeEnabled();
      expect(store.getResearch(research.research_id).status).toBe("running");
      expect(() => service.resume("repeat-resume-during-restart")).toThrow(
        "Research is already running",
      );
      await expect(
        page.getByRole("button", { name: "Keep paused", exact: true }),
      ).toHaveCount(0);
      // Resume releases all roles together; users can pause again during startup.
      await page.getByRole("button", { name: "Pause", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Resume", exact: true }),
      ).toBeEnabled();
      service.pause("repeat-pause-during-restart");
      expect(store.getResearch(research.research_id).researcher_status).toBe(
        "starting",
      );
      expect(store.getResearch(research.research_id).pause_reason).toBe("user");
      expect(store.getResearch(research.research_id).status).toBe("paused");
      expect(store.getResearch(research.research_id).worker_launches).toBe(4);
      expect(store.worker(research.research_id, ids[3]!).status).toBe(
        "running",
      );
      await page.getByRole("link", { name: /Population/ }).click();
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
