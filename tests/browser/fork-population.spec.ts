import { expect, test } from "@playwright/test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { usageScopeType } from "../../src/pi/usage.js";
import { startServer } from "../../src/server/index.js";
import { supervisorRunKey } from "../../src/supervisor/run-record.js";
import { ResearchService } from "../../src/supervisor/service.js";
import { runPaths } from "../../src/worker-paths.js";
import { workerFixture } from "../support/research.js";
import { writeSessionFile } from "../support/session-file.js";
import { connectionFixture } from "./connection-fixture.js";

test("two forks replay from the original baseline and accumulate time and usage across the stops", async ({
  page,
}) => {
  const fixture = await connectionFixture(Date.now() - 18_000_000);
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let supervisor: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const parent = fixture.research;
    const reply = (input: number, output: number, cacheRead: number) => ({
      ...fauxAssistantMessage("Response"),
      usage: {
        input,
        output,
        cacheRead,
        cacheWrite: 0,
        totalTokens: input + output + cacheRead,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    const timestamp = new Date().toISOString();
    const usageSession = (
      name: string,
      input: number,
      output: number,
      cached: number,
    ) =>
      writeSessionFile(join(fixture.root, name), [
        {
          type: "custom",
          customType: usageScopeType,
          id: "scope",
          parentId: null,
          timestamp,
          data: { session_id: name },
        },
        {
          type: "message",
          id: "reply",
          parentId: "scope",
          timestamp,
          message: reply(input, output, cached),
        },
      ]);
    const inherited = workerFixture(parent, "oldworker123");
    inherited.description = "Inherited proposal";
    inherited.status = "failed";
    inherited.session = writeSessionFile(
      join(fixture.root, "inherited.jsonl"),
      [
        {
          type: "custom",
          customType: usageScopeType,
          id: "usage-scope",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: { session_id: "inherited.jsonl" },
        },
        {
          type: "message",
          id: "first-message",
          parentId: "usage-scope",
          timestamp: new Date().toISOString(),
          message: {
            role: "user",
            content: "Original Worker conversation",
            timestamp: Date.now(),
          },
        },
        {
          type: "message",
          id: "worker-reply",
          parentId: "first-message",
          timestamp: new Date().toISOString(),
          message: reply(1000, 100, 1000),
        },
      ],
    );
    fixture.store.mutate(parent.research_id, "old_worker", (m) =>
      fixture.store.saveWorker(m, inherited),
    );
    // The response made it to the native file before shutdown, but its ref was never published.
    await appendFile(
      inherited.session.file_path,
      JSON.stringify({
        type: "message",
        id: "unpublished",
        parentId: "worker-reply",
        timestamp,
        message: reply(1000, 0, 0),
      }) + "\n",
    );
    const run = runPaths(inherited.experiment_path, 1);
    await mkdir(run.output_directory, { recursive: true });
    await writeFile(
      run.log_path,
      "Preserved output from an interrupted experiment",
    );
    fixture.store.mutate(parent.research_id, "old_run", (m) =>
      fixture.store.saveEvaluation(m, {
        evaluation_id: "old-run",
        research_id: parent.research_id,
        worker_id: inherited.worker_id,
        run_number: 1,
        code_commit: inherited.parent_commit,
        output_commit: null,
        ...run,
        archive_error: null,
        status: "unknown",
        command: "fixture",
        created_at: Date.now(),
        finished_at: Date.now(),
        pid: null,
        process_start_identity: null,
        exit_code: null,
        metrics: null,
        error: null,
      }),
    );
    const addResult = (
      research: typeof parent,
      id: string,
      description: string,
      elapsed: number,
    ) =>
      fixture.store.mutate(research.research_id, "worker_completed", (m) =>
        fixture.store.saveWorker(m, {
          ...workerFixture(research, id),
          description,
          status: "completed",
          created_at: research.created_at + elapsed / 2,
          finished_at: research.created_at + elapsed,
          final_commit: research.baseline.commit,
          result: { primary: { loss: 0.4 }, auxiliary: {}, selected_runs: [1] },
        }),
      );
    addResult(parent, "oldmeasured1", "Inherited measured result", 1_800_000);
    const parentEnded = parent.created_at + 7_200_000;
    fixture.store.setMetadata(
      supervisorRunKey(parent.research_id, parent.supervisor_instance_id!),
      {
        started_at: new Date(parent.created_at).toISOString(),
        exit: {
          reason: "user_stop",
          recorded_at: new Date(parentEnded).toISOString(),
        },
      },
    );
    fixture.stop();
    const sourceEnd = fixture.store.getResearch(
      parent.research_id,
    ).state_version;
    const middle = {
      ...parent,
      research_id: "middlefork12",
      created_at: parentEnded + 3_600_000,
      status: "stopped" as const,
      supervisor_instance_id: null,
    };
    fixture.store.createResearch(middle, {
      parentResearchId: parent.research_id,
    });
    const middleInstance = "middle-instance";
    fixture.store.mutate(middle.research_id, "worker_queued", (m) => {
      m.research.status = "running";
      m.research.supervisor_instance_id = middleInstance;
      m.research.researcher_session = usageSession(
        "middle.jsonl",
        300,
        50,
        100,
      );
      fixture.store.saveWorker(m, {
        ...workerFixture(middle, "middleworker1"),
        description: "Middle proposal",
      });
    });
    const middleEnded = middle.created_at + 1_200_000;
    fixture.store.setMetadata(
      supervisorRunKey(middle.research_id, middleInstance),
      {
        started_at: new Date(middle.created_at).toISOString(),
        last_activity_at: new Date(middleEnded).toISOString(),
        exit: {
          reason: "unclean_exit",
          recorded_at: new Date(middleEnded + 600_000).toISOString(),
        },
      },
    );
    const middleStop = fixture.store.mutate(
      middle.research_id,
      "supervisor_closed",
      (m) => {
        m.research.status = "stopped";
        m.research.researcher_status = "stopped";
      },
    );
    const forkOffset = sourceEnd + middleStop.seq;
    const fork = {
      ...parent,
      research_id: "browserfork1",
      created_at: middleEnded + 3_600_000,
      status: "running" as const,
    };
    fixture.store.createResearch(fork, {
      parentResearchId: middle.research_id,
    });
    addResult(fork, "newworker123", "Fresh proposal", 900_000);
    const forkEnd = fixture.store.mutate(
      fork.research_id,
      "session_updated",
      (m) => {
        m.research.researcher_session = usageSession("fork.jsonl", 100, 25, 0);
      },
    ).seq;
    const service = new ResearchService(fixture.store, fork.research_id);
    supervisor = await startServer(fixture.store, service, { apiOnly: true });
    server = await startServer(fixture.store, service, {
      webDirectory: resolve("dist/web"),
      apiProxy: supervisor.address,
      apiProxyToken: fixture.store.issueToken(fork.research_id, "admin"),
    });
    const publicMeta = await page.request.get(server.address + "/api/meta", {
      ignoreHTTPSErrors: true,
    });
    expect(await publicMeta.json()).not.toHaveProperty("timeline");
    const sourceSession = inherited.session.file_path;
    await rename(sourceSession, sourceSession + ".saved");
    const partialMeta = await page.request.get(server.address + "/api/meta", {
      headers: { "X-Evoresearch-Token": server.browserToken! },
    });
    expect(await partialMeta.json()).toMatchObject({
      prior: { usage: { total_tokens: 450, incomplete: true } },
    });
    await rename(sourceSession + ".saved", sourceSession);
    const metadata = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/meta",
    );
    const initial = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/snapshot",
    );
    await page.goto(server.address + "/#token=" + server.browserToken);
    const loaded = await (await initial).json();
    const { timeline, prior } = await (await metadata).json();
    expect(prior.usage).toMatchObject({
      total_tokens: 3550,
      incomplete: false,
    });
    expect(loaded.inherited.workers).toHaveLength(3);
    expect(loaded.prior).toMatchObject({
      elapsed: 8_400_000,
      estimated: true,
      usage: { total_tokens: 3550, cache_hit_rate: 1100 / 3400 },
    });
    const total = page.locator(".stat").filter({ hasText: "TOTAL TOKENS" });
    await expect(total).toContainText("3.7k");
    await expect(total).toContainText("Cache hit 31.4%");
    expect(
      timeline.map(({ research_id }: { research_id: string }) => research_id),
    ).toEqual([parent.research_id, middle.research_id, fork.research_id]);
    expect(timeline[2]).toMatchObject({
      research_id: fork.research_id,
      after_seq: forkOffset,
      elapsed_before: 8_400_000,
    });
    expect(timeline[2].elapsed_before).toBeLessThan(
      fork.created_at - parent.created_at,
    );
    const slider = page.getByRole("slider", { name: "History event sequence" });
    await expect(slider).toHaveAttribute("max", String(forkOffset + forkEnd));
    await page.getByRole("link", { name: "Results" }).click();
    const chart = page.locator(".progress-chart").first();
    const points = chart.locator(".data-point");
    await expect(points).toHaveCount(3);
    await points.first().focus();
    const baselinePreview = page.getByRole("region", {
      name: "Result summary",
    });
    await expect(baselinePreview).toContainText("Prepared baseline");
    await expect(baselinePreview.locator(".preview-meta .muted")).toHaveCount(
      0,
    );
    await baselinePreview
      .getByRole("button", { name: "Close result summary" })
      .click();
    const positions = await points.evaluateAll((elements) =>
      elements.map((element) => Number(element.getAttribute("cx"))),
    );
    expect(positions[1]).toBeGreaterThan(positions[0]!);
    expect(positions[2]).toBeGreaterThan(positions[1]!);
    await page.getByRole("link", { name: "Population" }).click();
    const canvas = page.getByLabel("Population inheritance canvas");
    await expect(canvas.getByText("Inherited proposal")).toBeVisible();
    await expect(canvas.getByText("Middle proposal")).toBeVisible();
    await expect(canvas.getByText("Fresh proposal")).toBeVisible();
    const historyAt = (event: number) =>
      page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === "/api/snapshot" &&
          url.searchParams.get("as_of") === String(event) &&
          url.searchParams.get("timeline") === "1"
        );
      });
    const history = historyAt(1);
    await slider.press("Home");
    expect(await (await history).json()).toMatchObject({
      research: { research_id: parent.research_id },
      timeline_event: 1,
      as_of_seq: 1,
      workers: [],
      usage: { total_tokens: 0 },
    });
    await expect(canvas.getByText("Inherited proposal")).toHaveCount(0);
    await expect(canvas.getByText("Fresh proposal")).toHaveCount(0);
    await page.getByRole("link", { name: "Results" }).click();
    await expect(chart.locator(".data-point")).toHaveCount(1);
    await expect(chart.locator(".data-point")).toHaveAttribute(
      "data-candidate-id",
      "baseline",
    );
    const ancestorEvent = historyAt(2);
    await slider.press("ArrowRight");
    expect(await (await ancestorEvent).json()).toMatchObject({
      research: { research_id: parent.research_id },
      as_of_seq: 2,
      workers: [{ worker_id: inherited.worker_id }],
      usage: { total_tokens: 2100 },
    });
    await expect(chart.locator(".data-point")).toHaveCount(1);
    const recorded = async (path: string) =>
      page.evaluate(
        async ({ path, token }) => {
          const response = await fetch(path, {
            headers: { "X-Evoresearch-Token": token! },
          });
          if (!response.ok) throw new Error(await response.text());
          return response.json();
        },
        { path, token: server!.browserToken },
      );
    const session = await recorded(
      "/api/session-log?view=history&timeline=1&as_of=2&target=oldworker123",
    );
    expect(JSON.stringify(session)).toContain("Original Worker conversation");
    const log = await recorded(
      `/api/artifact?timeline=1&as_of=${sourceEnd}&worker=oldworker123&kind=log&evaluation_id=old-run`,
    );
    expect(log.text).toBe("Preserved output from an interrupted experiment");
    const parentEndFrame = await recorded(
      `/api/snapshot?timeline=1&as_of=${sourceEnd}`,
    );
    expect(parentEndFrame).toMatchObject({
      timing: { stopped_at: parentEnded },
      usage: { total_tokens: 3100 },
    });
    const nextSegment = await recorded(
      `/api/snapshot?timeline=1&as_of=${sourceEnd + 1}`,
    );
    expect(nextSegment).toMatchObject({
      research: { research_id: middle.research_id },
      as_of_seq: 1,
      workers: [],
      prior: { elapsed: 7_200_000, usage: { total_tokens: 3100 } },
    });
    expect(
      nextSegment.inherited.workers
        .map((worker: { worker_id: string }) => worker.worker_id)
        .sort(),
    ).toEqual(["oldmeasured1", inherited.worker_id]);
    await page.getByRole("link", { name: "Agents" }).click();
    const startMiddle = historyAt(sourceEnd + 1);
    for (let event = 2; event < sourceEnd + 1; event++)
      await slider.press("ArrowRight");
    expect((await startMiddle).ok()).toBe(true);
    const clock = page.locator(".stat").filter({ hasText: "RESEARCH TIME" });
    await expect(clock).toContainText("2h 0m");
    await expect(clock).toContainText("At research start");
    await expect(total).toContainText("3.1k");
    await page.getByRole("link", { name: "Population" }).click();
    await canvas.locator('[data-id="oldworker123"]').click();
    await page.getByRole("button", { name: "Runs", exact: true }).click();
    const artifactAt = (seq: number | null) =>
      page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === "/api/artifact" &&
          url.searchParams.get("evaluation_id") === "old-run" &&
          url.searchParams.get("timeline") === (seq === null ? null : "1") &&
          url.searchParams.get("as_of") === (seq === null ? null : String(seq))
        );
      });
    const archivedLog = artifactAt(sourceEnd + 1);
    const card = page.getByRole("article", { name: "run-1", exact: true });
    await card.locator("summary").click();
    expect((await archivedLog).ok()).toBe(true);
    await expect(card).toContainText(
      "Preserved output from an interrupted experiment",
    );
    const liveLog = artifactAt(null);
    await page.getByRole("button", { name: "Return to current state" }).click();
    expect((await liveLog).ok()).toBe(true);
    await expect(card).toContainText(
      "Preserved output from an interrupted experiment",
    );

    const rewind = historyAt(sourceEnd + 1);
    await slider.fill(String(sourceEnd + 1));
    expect((await rewind).ok()).toBe(true);
    await page.getByRole("link", { name: "Agents" }).click();
    const repaired = historyAt(sourceEnd + 2);
    await slider.press("ArrowRight");
    expect(await (await repaired).json()).toMatchObject({
      timing: { last_activity_at: middleEnded },
    });
    await expect(clock).toContainText("≈ 2h 20m");
    await expect(clock).toContainText("Estimated from last activity");
    const startFork = historyAt(forkOffset + 1);
    for (let event = sourceEnd + 2; event < forkOffset + 1; event++)
      await slider.press("ArrowRight");
    expect((await startFork).ok()).toBe(true);
    await expect(clock).toContainText("≈ 2h 20m");
    await expect(total).toContainText("3.5k");
    await page.getByRole("link", { name: "Results" }).click();
    const last = historyAt(forkOffset + forkEnd);
    await slider.press("End");
    const newest = await (await last).json();
    expect(newest).toMatchObject({
      research: { research_id: fork.research_id },
      as_of_seq: forkEnd,
      usage: { total_tokens: 125 },
    });
    expect(newest.inherited).toBeUndefined();
    await expect(chart.locator(".data-point")).toHaveCount(3);
  } finally {
    await page.close();
    await server?.close();
    await supervisor?.close();
    await fixture.close();
  }
});
