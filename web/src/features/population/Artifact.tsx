import { useEffect, useState } from "react";
import { MarkdownDocument } from "@/components/MarkdownDocument";
import { JsonCode } from "@/components/JsonCode";
import { api } from "@/lib/api";

export type ArtifactKind = "report" | "result" | "log";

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
  const identity = JSON.stringify([workerId, kind, evaluationId]);
  const [loaded, setLoaded] = useState<{
    identity: string;
    seq: number | undefined;
    text: string;
  } | null>(null);
  const [failure, setFailure] = useState<{
    identity: string;
    seq: number | undefined;
    message: string;
  } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    setFailure(null);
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
          setLoaded({ identity, seq, text: result.text });
          setFailure(null);
        }
      } catch (e) {
        if (!controller.signal.aborted)
          setFailure({ identity, seq, message: (e as Error).message });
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
  }, [workerId, kind, seq, evaluationId, refresh, identity]);
  if (failure?.identity === identity && failure.seq === seq)
    return <p className="muted">{failure.message}</p>;
  // Keep an earlier verified frame while loading forward, but never expose
  // future evidence when seeking backward or switching Worker/artifact.
  const value =
    loaded?.identity === identity &&
    (seq === undefined || (loaded.seq !== undefined && loaded.seq <= seq))
      ? loaded.text
      : null;
  if (value === null)
    return <p className="muted artifact-loading">Loading recorded artifact…</p>;
  const content = value || "No content recorded at this point.";
  return kind === "report" ? (
    <MarkdownDocument content={content} highlightJson />
  ) : kind === "result" && value ? (
    <JsonCode text={value} className="artifact" />
  ) : (
    <pre className="artifact">{content}</pre>
  );
}
