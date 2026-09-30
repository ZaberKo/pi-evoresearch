import { randomInt, createHash } from "node:crypto";
import { mkdir, open, rename } from "node:fs/promises";
import { dirname, resolve, relative, isAbsolute, sep } from "node:path";
export function id(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from(
    { length: 12 },
    () => alphabet[randomInt(alphabet.length)],
  ).join("");
}
export const hash = (value: string | Buffer): string =>
  createHash("sha256").update(value).digest("hex");
export function fail(message: string, code = "invalid_request"): never {
  throw Object.assign(new Error(message), { code });
}
export function inside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
  );
}
export async function atomicWrite(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + "." + id() + ".tmp";
  const f = await open(temp, "wx", 0o600);
  try {
    await f.writeFile(text);
    await f.sync();
  } finally {
    await f.close();
  }
  await rename(temp, path);
  // Windows cannot open directories for fsync; the file itself was synced above.
  if (process.platform === "win32") return;
  const dir = await open(dirname(path), "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}
/** Node clamps delays above 2^31-1 ms to 1 ms. Keep long deadlines in safe chunks. */
export function scheduleTimeout(
  delayMs: number,
  callback: () => void,
): () => void {
  if (Number.isNaN(delayMs) || delayMs < 0)
    throw new RangeError("Timeout must be nonnegative");
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout>;
  let cancelled = false;
  const arm = () => {
    // Infinity can result from converting a very large, finite seconds budget.
    const remaining = delayMs - (performance.now() - started);
    timer = setTimeout(
      () => {
        if (cancelled) return;
        if (performance.now() - started >= delayMs) callback();
        else arm();
      },
      Math.min(2_147_483_647, Math.max(0, Math.ceil(remaining))),
    );
  };
  arm();
  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}
export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
export function errorCode(error: unknown): string {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code.length > 0
  )
    return error.code;
  return "internal_error";
}
