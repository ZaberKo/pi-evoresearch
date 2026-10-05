import Database from "better-sqlite3";

/** Database failures remain identifiable through query/context error wrappers. */
export function findDatabaseError(
  error: unknown,
): InstanceType<typeof Database.SqliteError> | undefined {
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof Database.SqliteError) return error;
    seen.add(error);
    error = error.cause;
  }
  return undefined;
}
