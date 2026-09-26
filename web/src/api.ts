export class ApiFailure extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: {
      ...init?.headers,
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
  const token = fragment.get("token");
  if (token) {
    await api("/api/session", {
      method: "POST",
      body: JSON.stringify({ token }),
    });
    window.history.replaceState(
      window.history.state,
      "",
      window.location.pathname + window.location.search,
    );
  }
}
export function command(
  command: string,
  fields: Record<string, unknown> = {},
): Promise<{ commit_seq: number }> {
  return api("/api/commands", {
    method: "POST",
    body: JSON.stringify({
      request_id: Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join(""),
      command,
      ...fields,
    }),
  });
}
