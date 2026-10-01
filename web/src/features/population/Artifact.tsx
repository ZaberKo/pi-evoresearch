import { useEffect, useState } from "react";
import { MarkdownDocument } from "@/components/MarkdownDocument";
import { JsonCode } from "@/components/JsonCode";
import { api } from "@/lib/api";

export type ArtifactKind = "assignment" | "report" | "result" | "log";

export function Artifact({
  workerId,
  kind,
  seq,
  evaluationId,
  refresh = false,
}: {
  workerId: string;
  kind: ArtifactKind;
  seq?: number;
  refresh?: boolean;
  evaluationId?: string;
}) {
  const [value, setValue] = useState<string | null>(null),
    [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    setValue(null);
    setError("");
    const query = new URLSearchParams({ worker: workerId, kind });
    if (seq !== undefined) query.set("as_of", String(seq));
    if (evaluationId) query.set("evaluation_id", evaluationId);
    // Only an expanded live log polls. History remains pinned to its event,
    // and polling neither appends events nor overlaps outstanding requests.
    const load = async () => {
      try {
        const result = await api<{ text: string }>("/api/artifact?" + query, {
          signal: controller.signal,
        });
        if (!controller.signal.aborted) {
          setValue(result.text);
          setError("");
        }
      } catch (e) {
        if (!controller.signal.aborted) setError((e as Error).message);
      } finally {
        if (!controller.signal.aborted && refresh && kind === "log")
          timer = setTimeout(load, 1000);
      }
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [workerId, kind, seq, evaluationId, refresh]);
  if (error) return <p className="muted">{error}</p>;
  if (value === null)
    return <p className="muted artifact-loading">Loading recorded artifact…</p>;
  const content = value || "No content recorded at this point.";
  return kind === "assignment" || kind === "report" ? (
    <MarkdownDocument content={content} highlightJson />
  ) : kind === "result" && value ? (
    <JsonCode text={value} className="artifact" />
  ) : (
    <pre className="artifact">{content}</pre>
  );
}
