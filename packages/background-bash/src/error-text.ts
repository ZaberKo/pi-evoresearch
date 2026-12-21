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

export function diagnosticField(label: string, text: string) {
  return label + (startsWithRawError(text) ? ":\n" : ": ") + text;
}

/** Git and filesystem calls can also throw framework validation errors.
 * ProcessGuard forwards the OS error code without the original syscall.
 */
export function executionErrorText(error: unknown): string {
  const message = errorMessage(error);
  // RPC can return the already formatted diagnostic with the original errno.
  if (
    startsWithRawError(message) ||
    (message.includes("\n" + rawStart) && message.includes(rawEnd))
  )
    return message;
  if (
    error instanceof Error &&
    ("cmd" in error ||
      "syscall" in error ||
      Object.hasOwn(constants.errno, errorCode(error)))
  )
    return rawError(error);
  return message;
}
