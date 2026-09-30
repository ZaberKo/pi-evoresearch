import { createRequire } from "node:module";

export interface WindowsJob {
  assign(pid: number): void;
  activeProcesses(): number;
  terminate(): void;
  close(): void;
}

/** Called only by the dedicated ProcessGuard, before it accepts spawn requests.
 * The guard owns the only job handle. Windows closes it on normal exit or forced
 * termination, killing the guard's remaining descendants as well. Do not call
 * this in the Pi host: unrelated user tools must not become part of this job.
 */
export function createWindowsJob(): WindowsJob | undefined {
  if (process.platform !== "win32") return;
  // Optional native binding, loaded synchronously so no command can run before
  // registration. Missing/unsupported bindings are handled by the guard caller.
  const koffi = createRequire(import.meta.url)(
    "koffi",
  ) as typeof import("koffi");
  const kernel = koffi.load("kernel32.dll");
  const basicLimits = koffi.struct({
    PerProcessUserTimeLimit: "int64_t",
    PerJobUserTimeLimit: "int64_t",
    LimitFlags: "uint32_t",
    MinimumWorkingSetSize: "size_t",
    MaximumWorkingSetSize: "size_t",
    ActiveProcessLimit: "uint32_t",
    Affinity: "uintptr_t",
    PriorityClass: "uint32_t",
    SchedulingClass: "uint32_t",
  });
  const limitsType = koffi.struct({
    BasicLimitInformation: basicLimits,
    IoInfo: koffi.array("uint64_t", 6),
    ProcessMemoryLimit: "size_t",
    JobMemoryLimit: "size_t",
    PeakProcessMemoryUsed: "size_t",
    PeakJobMemoryUsed: "size_t",
  });
  const createJob = kernel.func("__stdcall", "CreateJobObjectW", "void *", [
    "void *",
    "void *",
  ]);
  const setLimits = kernel.func("__stdcall", "SetInformationJobObject", "int", [
    "void *",
    "int",
    "void *",
    "uint32_t",
  ]);
  const assign = kernel.func("__stdcall", "AssignProcessToJobObject", "int", [
    "void *",
    "void *",
  ]);
  const openProcess = kernel.func("__stdcall", "OpenProcess", "void *", [
    "uint32_t",
    "int",
    "uint32_t",
  ]);
  const terminate = kernel.func("__stdcall", "TerminateJobObject", "int", [
    "void *",
    "uint32_t",
  ]);
  const query = kernel.func("__stdcall", "QueryInformationJobObject", "int", [
    "void *",
    "int",
    "void *",
    "uint32_t",
    "void *",
  ]);
  const lastError = kernel.func("__stdcall", "GetLastError", "uint32_t", []);
  const close = kernel.func("__stdcall", "CloseHandle", "int", ["void *"]);
  const failure = (operation: string) =>
    new Error(operation + " failed (Windows error " + lastError() + ")");

  // Null security attributes make the handle non-inheritable; unnamed jobs
  // cannot accidentally share ownership with another research runtime.
  const job = createJob(null, null);
  if (!job) throw failure("CreateJobObjectW");
  try {
    const limits = Buffer.alloc(koffi.sizeof(limitsType));
    limits.writeUInt32LE(
      0x2000, // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; no breakaway flags.
      koffi.offsetof(basicLimits, "LimitFlags"),
    );
    if (!setLimits(job, 9, limits, limits.length))
      throw failure("SetInformationJobObject");
  } catch (error) {
    close(job);
    throw error;
  }
  let closed = false;
  return {
    assign(pid) {
      // AssignProcessToJobObject requires SET_QUOTA and TERMINATE access.
      const processHandle = openProcess(0x0100 | 0x0001, 0, pid);
      if (!processHandle) throw failure("OpenProcess");
      try {
        if (!assign(job, processHandle))
          throw failure("AssignProcessToJobObject");
      } finally {
        close(processHandle);
      }
    },
    terminate() {
      if (!terminate(job, 1)) throw failure("TerminateJobObject");
    },
    close() {
      if (closed) return;
      if (!close(job)) throw failure("CloseHandle");
      closed = true;
    },
    activeProcesses() {
      // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION: four LARGE_INTEGERs + four DWORDs.
      const accounting = Buffer.alloc(48);
      if (!query(job, 1, accounting, accounting.length, null))
        throw failure("QueryInformationJobObject");
      return accounting.readUInt32LE(40);
    },
  };
}

export function protectWindowsProcessTree(): WindowsJob | undefined {
  const job = createWindowsJob();
  if (!job) return;
  try {
    job.assign(process.pid);
    return job;
  } catch (error) {
    job.close();
    throw error;
  }
  // Self-owned protection is retained until process exit. Per-command jobs
  // are instead held by the outer guard, which can terminate and query them.
}
