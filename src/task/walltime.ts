// A portable subset of systemd.time: milliseconds through years. Months and
// years are fixed elapsed durations, not calendar arithmetic. No OS command runs.
const seconds = new Map<string, number>();
for (const [aliases, multiplier] of [
  ["ms msec", 0.001],
  ["s sec second seconds", 1],
  ["m min minute minutes", 60],
  ["h hr hour hours", 3600],
  ["d day days", 86400],
  ["w week weeks", 604800],
  ["M month months", 30.44 * 86400],
  ["y year years", 365.25 * 86400],
] as const)
  for (const alias of aliases.split(" ")) seconds.set(alias, multiplier);

/** Return elapsed seconds, normalized once at the task-file boundary. */
export function parseWalltime(value: unknown): number {
  const invalid: () => never = () => {
    throw new Error(
      "Invalid research task: max_walltime must be a positive duration such as 12h, 43s or 1h30min, or a number of seconds (at least 1ms)",
    );
  };
  let total = 0;
  if (typeof value === "number") total = value;
  else if (typeof value === "string") {
    const input = value.trim();
    const part = /(\d+(?:\.\d+)?|\.\d+)\s*([a-zA-Z]+)\s*/y;
    let offset = 0;
    while (offset < input.length) {
      part.lastIndex = offset;
      const match = part.exec(input);
      if (!match) invalid();
      const factor = seconds.get(match[2]!);
      if (factor === undefined) invalid();
      total += Number(match[1]) * factor;
      offset = part.lastIndex;
    }
  } else invalid();
  if (
    !Number.isFinite(total) ||
    total < 0.001 ||
    total * 1000 > Number.MAX_SAFE_INTEGER
  )
    invalid();
  return total;
}
