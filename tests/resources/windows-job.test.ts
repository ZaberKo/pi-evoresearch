import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import {
  createWindowsJob,
  protectWindowsProcessTree,
} from "../../packages/background-bash/dist/resources/windows-job.js";

// Exercise actual FFI structure layout while replacing only the OS calls.
const koffi = createRequire(import.meta.url)("koffi") as typeof import("koffi");
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
});

function nativeCalls(fail?: string) {
  const calls = {
    CreateJobObjectW: vi.fn(() => (fail === "CreateJobObjectW" ? null : 123n)),
    SetInformationJobObject: vi.fn(() =>
      fail === "SetInformationJobObject" ? 0 : 1,
    ),
    AssignProcessToJobObject: vi.fn(() =>
      fail === "AssignProcessToJobObject" ? 0 : 1,
    ),
    QueryInformationJobObject: vi.fn((_job, _kind, buffer: Buffer) => {
      buffer.writeUInt32LE(3, 40);
      return fail === "QueryInformationJobObject" ? 0 : 1;
    }),
    OpenProcess: vi.fn(() => (fail === "OpenProcess" ? null : -1n)),
    TerminateJobObject: vi.fn(() => (fail === "TerminateJobObject" ? 0 : 1)),
    GetLastError: vi.fn(() => 5),
    CloseHandle: vi.fn(() => 1),
  };
  const load = vi.spyOn(koffi, "load").mockReturnValue({
    func: (_convention: string, name: keyof typeof calls) => calls[name],
  } as unknown as ReturnType<typeof koffi.load>);
  Object.defineProperty(process, "platform", { value: "win32" });
  return { calls, load };
}

it("does not load a native Windows binding on POSIX", () => {
  const { load } = nativeCalls();
  Object.defineProperty(process, "platform", { value: "linux" });
  protectWindowsProcessTree();
  expect(load).not.toHaveBeenCalled();
});

it("enables kill-on-close before assigning the guard and retains sole handle ownership", () => {
  const { calls } = nativeCalls();
  protectWindowsProcessTree();
  expect(calls.CreateJobObjectW).toHaveBeenCalledWith(null, null);
  expect(calls.AssignProcessToJobObject).toHaveBeenCalledWith(123n, -1n);
  expect(
    calls.SetInformationJobObject.mock.invocationCallOrder[0],
  ).toBeLessThan(calls.AssignProcessToJobObject.mock.invocationCallOrder[0]!);
  const [job, kind, limits, size] = calls.SetInformationJobObject.mock
    .calls[0] as unknown as [bigint, number, Buffer, number];
  expect(job).toBe(123n);
  expect(kind).toBe(9);
  expect(size).toBe(process.arch === "ia32" ? 112 : 144);
  expect(limits.length).toBe(size);
  expect(limits.readUInt32LE(16)).toBe(0x2000);
  const remaining = Buffer.from(limits);
  remaining.writeUInt32LE(0, 16);
  expect(remaining.equals(Buffer.alloc(size))).toBe(true);
  expect(calls.CloseHandle).toHaveBeenCalledExactlyOnceWith(-1n);
});

it.each([
  "CreateJobObjectW",
  "SetInformationJobObject",
  "AssignProcessToJobObject",
])(
  "cleans up failed registration at %s without leaving an open handle",
  (operation) => {
    const { calls } = nativeCalls(operation);
    expect(protectWindowsProcessTree).toThrow(
      operation + " failed (Windows error 5)",
    );
    expect(calls.CloseHandle.mock.calls).toEqual(
      operation === "CreateJobObjectW"
        ? []
        : operation === "AssignProcessToJobObject"
          ? [[-1n], [123n]]
          : [[123n]],
    );
    if (operation !== "AssignProcessToJobObject")
      expect(calls.AssignProcessToJobObject).not.toHaveBeenCalled();
  },
);

it("reports a missing native library so the caller can use best-effort cleanup", () => {
  const { load } = nativeCalls();
  load.mockImplementation(() => {
    throw new Error("binding unavailable");
  });
  expect(protectWindowsProcessTree).toThrow("binding unavailable");
});

it("counts active processes including the command owner and reports inspection failure", () => {
  const { calls } = nativeCalls();
  const job = protectWindowsProcessTree()!;
  expect(job.activeProcesses()).toBe(3);
  expect(calls.QueryInformationJobObject).toHaveBeenCalledWith(
    123n,
    1,
    expect.any(Buffer),
    48,
    null,
  );
  calls.QueryInformationJobObject.mockReturnValue(0);
  expect(() => job.activeProcesses()).toThrow(
    "QueryInformationJobObject failed",
  );
});

it("holds a command Job outside its members and explicitly terminates and closes it", () => {
  const { calls } = nativeCalls();
  const job = createWindowsJob()!;
  expect(calls.AssignProcessToJobObject).not.toHaveBeenCalled();
  job.assign(42);
  expect(calls.OpenProcess).toHaveBeenCalledWith(0x101, 0, 42);
  job.terminate();
  expect(calls.TerminateJobObject).toHaveBeenCalledWith(123n, 1);
  job.close();
  job.close();
  expect(calls.CloseHandle.mock.calls).toEqual([[-1n], [123n]]);
});
it("reports assignment and termination failures without losing the owning handle", () => {
  const { calls } = nativeCalls("OpenProcess");
  const job = createWindowsJob()!;
  expect(() => job.assign(42)).toThrow("OpenProcess failed");
  calls.TerminateJobObject.mockReturnValue(0);
  expect(() => job.terminate()).toThrow("TerminateJobObject failed");
  job.close();
});
