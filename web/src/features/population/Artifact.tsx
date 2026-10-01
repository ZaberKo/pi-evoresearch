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
}: {
  workerId: string;
  kind: ArtifactKind;
  seq: number;
  evaluationId?: string;
}) {
  // Callers key this by artifact identity only; a history move keeps the
  // previous text on screen until the recorded version at `seq` arrives.
  const [value, setValue] = useState<string | null>(null),
    [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    const query = new URLSearchParams({
      worker: workerId,
      kind,
      as_of: String(seq),
    });
    if (evaluationId) query.set("evaluation_id", evaluationId);
    void api<{ text: string }>("/api/artifact?" + query, {
      signal: controller.signal,
    })
      .then((v) => {
        if (!controller.signal.aborted) setValue(v.text);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [workerId, kind, seq, evaluationId]);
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
