import { afterEach, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { request, supervisorChannel } from "../../src/runner/rpc.js";
import { deferred } from "../support/supervisor.js";
import { fail } from "../../src/util.js";

afterEach(() => vi.useRealTimers());

it.each([
  "register",
  "session",
  "failed",
  "close_worker",
  "review_result",
  "request_review",
  "begin_evaluation",
])(
  "waits for delayed %s confirmation without polling or resubmitting",
  async (method) => {
    vi.useFakeTimers();
    const result = deferred<unknown>();
    const submit = vi.fn(() => result.promise);
    const pending = request(submit, method, {}, "once");
    await vi.advanceTimersByTimeAsync(65000);
    expect(submit).toHaveBeenCalledExactlyOnceWith("once", method, {});
    result.resolve({ ok: true });
    await expect(pending).resolves.toEqual({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("aborts the wait without suppressing final cleanup requests", async () => {
  const controller = new AbortController();
  const submit = vi.fn(async () => new Promise(() => {}));
  const call = (method: string) =>
    request(submit, method, {}, "id", controller.signal);
  const pending = call("register");
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: "request_cancelled" });
  await expect(call("register")).rejects.toThrow("before submission");
  expect(submit).toHaveBeenCalledTimes(1);
  for (const method of ["finish_evaluation", "cancel_evaluation_request"]) {
    await expect(call(method)).rejects.toMatchObject({
      code: "request_cancelled",
    });
    expect(submit).toHaveBeenCalledWith("id", method, {});
  }
});

it("multiplexes role events and bidirectional requests on real IPC and rejects waits on disconnect", async () => {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {roleChannel} from "./dist/runner/rpc.js";
    const commands=new Map();
    const rpc=roleChannel(process,commands);
    process.send({type:"ready"});
    const result=await rpc.submit("a","session",{value:1});
    try{await rpc.submit("b","failed",{});}
    catch({code,message}){process.send({type:"result",result,code,message,commands:[...commands]});}
    try{await rpc.submit("c","wait",{});}
    catch{await rpc.close(); process.exitCode=0;}
  `,
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const quit = once(child, "exit");
  const received = deferred<unknown>();
  child.on("message", (msg: { type?: string }) => {
    if (msg.type === "result") received.resolve(msg);
  });
  const ready = deferred<void>();
  const wait = deferred<void>();
  const compact = supervisorChannel(child, async (id, method, args) => {
    if (method === "session") {
      await ready.promise;
      return { id, args };
    }
    if (method === "failed") fail("没有可用名额", "capacity_full");
    wait.resolve();
    return new Promise(() => {});
  });
  try {
    child.send({ type: "session_snapshot" });
    await compact("manual", "summarize");
    ready.resolve();
    await expect(received.promise).resolves.toEqual({
      type: "result",
      result: { id: "a", args: { value: 1 } },
      code: "capacity_full",
      message: "没有可用名额",
      commands: [["manual", "summarize"]],
    });
    await wait.promise;
    child.disconnect();
    await expect(quit).resolves.toEqual([0, null]);
    await expect(compact("late")).rejects.toThrow();
  } finally {
    if (child.exitCode === null) child.kill();
    await quit;
  }
});

it("hands off the last cleanup before closing IPC without waiting for the outcome", async () => {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {roleChannel,request} from "./dist/runner/rpc.js";
    const rpc=roleChannel(process,new Map());
    await request(rpc.submit,"finish_evaluation",{exit_code:0},"final",AbortSignal.abort())
      .catch(error=>{if(error.code!=="request_cancelled")throw error;});
    await rpc.close();
    process.disconnect();
  `,
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const delivered = vi.fn(async () => new Promise(() => {}));
  supervisorChannel(child, delivered);
  try {
    await expect(once(child, "exit")).resolves.toEqual([0, null]);
    expect(delivered).toHaveBeenCalledExactlyOnceWith(
      "final",
      "finish_evaluation",
      { exit_code: 0 },
    );
  } finally {
    if (child.exitCode === null) child.kill();
  }
});
