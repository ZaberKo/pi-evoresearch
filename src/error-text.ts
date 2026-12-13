import { constants } from "node:os";
import { errorCode, errorMessage } from "./util.js";

const rawStart = "<raw_error>\n";
const rawEnd = "\n</raw_error>";

export function startsWithRawError(message: string): boolean {
  return message.startsWith(rawStart);
}

/** Only the underlying diagnostic belongs inside the tag. */
export function rawError(error: unknown): string {
  const text = errorMessage(error);
  return `${rawStart}${text}${text.endsWith("\n") ? "" : "\n"}</raw_error>`;
}

/** A shortened notification must not put the following Worker inside a diagnostic. */
export function errorPreview(message: string, limit: number): string {
  if (message.length <= limit) return message;
  const start = message.lastIndexOf(rawStart, limit);
  const end = start < 0 ? -1 : message.indexOf(rawEnd, start);
  if (end >= 0 && end + rawEnd.length > limit) {
    if (start + rawStart.length >= limit) return message.slice(0, start) + "…";
    return message.slice(0, Math.min(limit, end)) + "…" + rawEnd;
  }
  return message.slice(0, limit) + "…";
}

/** Git and filesystem calls can also throw framework validation errors.
 * ProcessGuard forwards the OS error code without the original syscall.
 */
export function executionErrorText(error: unknown): string {
  const message = errorMessage(error);
  // RPC can return the already formatted diagnostic with the original errno.
  if (startsWithRawError(message)) return message;
  if (
    error instanceof Error &&
    ("cmd" in error ||
      "syscall" in error ||
      Object.hasOwn(constants.errno, errorCode(error)))
  )
    return rawError(error);
  return message;
}
