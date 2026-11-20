import { afterEach, expect, it, vi } from "vitest";
import { Store } from "../../src/store/index.js";
import {
  supervisorRunKey,
  type SupervisorRun,
} from "../../src/supervisor/run-record.js";
import { supervisorFixture } from "../support/supervisor.js";

afterEach(() => vi.restoreAllMocks());

it("keeps stop time after reopening and isolates historical time from a later restart", async () => {
  const f = await supervisorFixture();
  const start = f.s.created_at;
  const clock = vi.spyOn(Date, "now").mockReturnValue(start + 10_000);
  const running = f.store.mutate(f.s.research_id, "first_run", (m) => {
    m.research.supervisor_instance_id = "first";
    f.store.setMetadata(supervisorRunKey(f.s.research_id, "first"), {
      started_at: new Date(start).toISOString(),
    } satisfies SupervisorRun);
  });
  clock.mockReturnValue(start + 60_000);
  const stopped = f.store.mutate(f.s.research_id, "first_stop", (m) => {
    m.research.status = "stopped";
    f.store.setMetadata(supervisorRunKey(f.s.research_id, "first"), {
      started_at: new Date(start).toISOString(),
      exit: {
        reason: "user_stop",
        recorded_at: new Date(start + 60_000).toISOString(),
      },
    } satisfies SupervisorRun);
  });
  clock.mockReturnValue(start + 86_400_000);
  const reopened = new Store(f.store.path);
  try {
    expect(reopened.snapshot(f.s.research_id).timing).toEqual({
      recorded_at: start + 60_000,
      stopped_at: start + 60_000,
      stop_time_estimated: false,
    });
  } finally {
    reopened.close();
  }
  f.store.mutate(f.s.research_id, "second_run", (m) => {
    m.research.status = "running";
    m.research.supervisor_instance_id = "second";
    f.store.setMetadata(supervisorRunKey(f.s.research_id, "second"), {
      started_at: new Date(start + 86_400_000).toISOString(),
    });
  });
  expect(f.store.snapshot(f.s.research_id).timing.stopped_at).toBeNull();
  expect(f.store.snapshot(f.s.research_id, running.seq).timing).toEqual({
    recorded_at: start + 10_000,
    stopped_at: null,
    stop_time_estimated: false,
  });
  expect(f.store.snapshot(f.s.research_id, stopped.seq).timing).toEqual({
    recorded_at: start + 60_000,
    stopped_at: start + 60_000,
    stop_time_estimated: false,
  });
});

it("does not mistake a detected crash's recovery timestamp for its stop time", async () => {
  const f = await supervisorFixture();
  const detected = f.s.created_at + 86_400_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(f.s.created_at + 30_000);
  const running = f.store.mutate(f.s.research_id, "running", (m) => {
    m.research.supervisor_instance_id = "crashed";
    m.research.status = "running";
  }).seq;
  clock.mockReturnValue(detected);
  const repair = f.store.mutate(f.s.research_id, "worker_interrupted", (m) => {
    m.research.researcher_status = "failed";
  }).seq;
  f.store.mutate(f.s.research_id, "recovered", (m) => {
    m.research.status = "stopped";
    m.research.supervisor_instance_id = "crashed";
    f.store.setMetadata(supervisorRunKey(f.s.research_id, "crashed"), {
      started_at: new Date(f.s.created_at).toISOString(),
      last_activity_at: new Date(f.s.created_at + 60_000).toISOString(),
      exit: {
        reason: "unclean_exit",
        recorded_at: new Date(detected).toISOString(),
      },
    } satisfies SupervisorRun);
  });
  expect(f.store.snapshot(f.s.research_id, running).timing).not.toHaveProperty(
    "last_activity_at",
  );
  expect(f.store.snapshot(f.s.research_id, repair).timing).toMatchObject({
    recorded_at: detected,
    last_activity_at: f.s.created_at + 60_000,
    stopped_at: null,
  });
  expect(f.store.snapshot(f.s.research_id).timing).toEqual({
    recorded_at: detected,
    stopped_at: f.s.created_at + 60_000,
    stop_time_estimated: true,
  });
  const stopped = f.store.getResearch(f.s.research_id).state_version;
  f.store.mutate(f.s.research_id, "restarted", (m) => {
    m.research.status = "running";
    m.research.supervisor_instance_id = "new";
  });
  expect(f.store.snapshot(f.s.research_id).timing.stop_time_estimated).toBe(
    false,
  );
  expect(f.store.snapshot(f.s.research_id, stopped).timing).toMatchObject({
    stopped_at: f.s.created_at + 60_000,
    stop_time_estimated: true,
  });
});
