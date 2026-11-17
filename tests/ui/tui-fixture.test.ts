import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { command, sessionLog, snapshot } from "../../src/client.js";
import { startFixture } from "../../src/dev/fixtures.js";
import { Store } from "../../src/store/index.js";
import { liveConversation } from "../../src/ui/remote-session.js";

it.each(["running", "paused", "stopped"] as const)(
  "serves %s demo data through the TUI's session and input APIs",
  async (status) => {
    const { connection, close } = await startFixture({ ui: "tui", status });
    try {
      const data = await snapshot(connection);
      expect(data.research.status).toBe(status);
      expect(dirname(data.research.directory)).toBe(
        fileURLToPath(new URL("../../.evoresearch-fixtures", import.meta.url)),
      );
      const context = await sessionLog(
        connection,
        "researcher",
        undefined,
        "context",
      );
      const history = await sessionLog(connection, "researcher");
      expect(context.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "compaction" }),
        ]),
      );
      expect(history.path).toBe(context.path);
      expect(existsSync(history.path!)).toBe(true);
      expect(history.next_before).toBeGreaterThan(0);
      expect(history.total).toBeGreaterThan(context.total);

      const session = await liveConversation(connection, "researcher");
      const message = () =>
        command(connection, "message", {
          text: "Inspect this run",
          mode: "queue",
        });
      if (status === "running") {
        expect(session.reset?.display.response_speed).toMatchObject({
          tokens_per_second: 84.3,
        });
        await message();
        const updated = await snapshot(connection);
        expect(updated.messages.at(-1)?.text).toBe("Inspect this run");
      } else if (status === "paused") {
        expect(data.research.researcher_status).toBe("api_error");
        expect(session.reset?.display.response_speed).toBeNull();
        await expect(message()).rejects.toThrow(/input is unavailable/);
      } else {
        expect(session.live).toBe(false);
        expect(data.timing.stopped_at).toBeGreaterThan(
          data.research.created_at,
        );
        expect(data.workers.map((worker) => worker.status)).toContain(
          "interrupted",
        );
        expect(
          data.reviews.some((review) => review.status === "interrupted"),
        ).toBe(true);
        await expect(message()).rejects.toThrow(/read-only inspection/);
      }

      const [earlier, later] = data.reviews;
      expect(earlier?.decision).toBe("changes_requested");
      expect(later?.decision).toBe("approved");
      expect(earlier?.worker_id).toBe(later?.worker_id);
      const latest = await sessionLog(
        connection,
        "reviewer:" + later!.worker_id,
      );
      expect(latest.path).toBe(later!.session?.file_path);
      expect(latest.path).not.toBe(earlier!.session?.file_path);

      if (status === "running") {
        const failed = data.workers.find(
          (worker) => worker.status === "failed",
        )!;
        const store = new Store(join(data.research.directory, "state.sqlite"));
        try {
          const researchId = data.research.research_id;
          const events = store.events(researchId, 0);
          const failedHistory = events
            .filter(
              (event) => event.effects.worker?.entity_id === failed.worker_id,
            )
            .map(
              (event) =>
                store
                  .snapshot(researchId, event.seq)
                  .workers.find(
                    (worker) => worker.worker_id === failed.worker_id,
                  )?.status,
            );
          expect(new Set(failedHistory)).toEqual(
            new Set(["reviewing", "evaluating", "failed"]),
          );
          expect(failed.result).toBeNull();
          expect(data.evaluations).toContainEqual(
            expect.objectContaining({
              worker_id: failed.worker_id,
              status: "succeeded",
            }),
          );

          const reviewedWorker = later!.worker_id;
          const completion = events.find(
            (event) =>
              event.effects.worker?.entity_id === reviewedWorker &&
              event.effects.worker.changes.some(
                (change) =>
                  change.operation === "set" &&
                  change.path[0] === "status" &&
                  change.value === "completed",
              ),
          )!;
          const runs = store
            .snapshot(researchId, completion.seq)
            .evaluations.filter((run) => run.worker_id === reviewedWorker);
          const firstRunEvent = events.find(
            (event) =>
              event.effects.evaluation?.entity_id === runs[0]?.evaluation_id,
          )!;
          expect(
            store.snapshot(researchId, firstRunEvent.seq).reviews,
          ).toContainEqual(later);
          expect(runs.map((run) => run.status)).toEqual([
            "failed",
            "succeeded",
            "succeeded",
          ]);
          expect(
            runs.every((run) => run.code_commit === later!.reviewed_commit),
          ).toBe(true);

          const duringEvaluation = await sessionLog(
            connection,
            reviewedWorker,
            firstRunEvent.seq,
          );
          expect(duringEvaluation.path).toBeTruthy();
          expect(JSON.stringify(duringEvaluation.entries)).toContain(
            "I prepared the implementation",
          );
          expect(JSON.stringify(duringEvaluation.entries)).not.toContain(
            "I recorded the final comparison",
          );
          expect(
            JSON.stringify(
              (await sessionLog(connection, reviewedWorker, completion.seq))
                .entries,
            ),
          ).toContain("I recorded the final comparison");
        } finally {
          store.close();
        }
      }
    } finally {
      await Promise.all([close(), close()]);
    }
    expect(existsSync(connection.research.directory)).toBe(false);
  },
);
