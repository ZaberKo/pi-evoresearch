export class ApiFailure extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}
const tokenKey = "evoresearch.dashboard-token";
function token(): string {
  const value = sessionStorage.getItem(tokenKey);
  if (!value) throw new Error("Open the dashboard from Pi to authenticate.");
  return value;
}
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...init?.headers,
      "X-Evoresearch-Token": token(),
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  if (!response.ok) {
    let detail = response.statusText;
    try {
      const body = await response.json();
      detail = body.error ?? detail;
    } catch {}
    throw new ApiFailure(detail, response.status);
  }
  return response.json() as Promise<T>;
}
export async function authenticate(): Promise<void> {
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  const urlToken = fragment.get("token");
  if (urlToken) {
    sessionStorage.setItem(tokenKey, urlToken);
    window.history.replaceState(
      window.history.state,
      "",
      window.location.pathname + window.location.search,
    );
  }
  token();
}

/** Stream server-sent events through fetch so authentication stays in a header. */
export async function streamEvents(
  path: string,
  signal: AbortSignal,
  onOpen: () => void,
  onEvent: (type: string, data: string) => void,
): Promise<void> {
  const response = await fetch(path, {
    signal,
    headers: { "X-Evoresearch-Token": token() },
  });
  if (!response.ok) throw new ApiFailure(response.statusText, response.status);
  if (!response.body) throw new Error("Event stream has no body");
  onOpen();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let eventType = "message";
  let data: string[] = [];
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      pending += decoder.decode(chunk.value, { stream: true });
      if (pending.length > 1024 * 1024)
        throw new Error("Event stream line is too long");
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline).replace(/\r$/, "");
        pending = pending.slice(newline + 1);
        if (!line) {
          if (data.length) onEvent(eventType, data.join("\n"));
          eventType = "message";
          data = [];
        } else if (line.startsWith("event:")) {
          eventType = line.slice(6).trimStart();
        } else if (line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /, ""));
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
export function newRequestId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export function command(
  command: string,
  fields: Record<string, unknown> = {},
): Promise<{ commit_seq: number }> {
  return api("/api/commands", {
    method: "POST",
    body: JSON.stringify({
      ...fields,
      command,
      request_id: fields.request_id ?? newRequestId(),
    }),
  });
}
