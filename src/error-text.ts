export {
  rawError,
  diagnosticField,
  executionErrorText,
  startsWithRawError,
} from "@zaberchann/pi-background-bash/diagnostics";

const rawStart = "<raw_error>\n";
const rawEnd = "\n</raw_error>";

/** A shortened notification must not put the following Worker inside a diagnostic. */
export function errorPreview(message: string, limit: number): string {
  const start = message.lastIndexOf(rawStart, limit);
  if (message.length <= limit)
    return start >= 0 && !message.includes(rawEnd, start)
      ? message + rawEnd
      : message;
  const end = start < 0 ? -1 : message.indexOf(rawEnd, start);
  if (start >= 0 && (end < 0 || end + rawEnd.length > limit)) {
    if (start + rawStart.length >= limit) return message.slice(0, start) + "…";
    return (
      message.slice(0, end < 0 ? limit : Math.min(limit, end)) + "…" + rawEnd
    );
  }
  return message.slice(0, limit) + "…";
}
