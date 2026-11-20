import { MarkdownDocument } from "@/components/MarkdownDocument";
import { JsonCode } from "@/components/JsonCode";
import { api } from "@/lib/api";
import { recordedParams, type RecordedFrame } from "@/lib/recorded-frame";
import { useFrameResource } from "@/lib/useFrameResource";

export type ArtifactKind = "report" | "result" | "log";

export function Artifact({
  workerId,
  kind,
  frame,
  evaluationId,
  refresh = false,
}: {
  workerId: string;
  kind: ArtifactKind;
  frame?: RecordedFrame;
  refresh?: boolean;
  evaluationId?: string;
}) {
  const seq = frame?.seq;
  const timeline = frame?.timeline ?? false;
  const identity = JSON.stringify([workerId, kind, evaluationId, timeline]);
  const resource = useFrameResource({
    identity,
    frame: seq,
    refreshMs: refresh && kind === "log" ? 1000 : 0,
    read: (requested, signal) => {
      const query = new URLSearchParams({
        worker: workerId,
        kind,
        ...recordedParams(
          requested === undefined ? undefined : { seq: requested, timeline },
        ),
      });
      if (evaluationId) query.set("evaluation_id", evaluationId);
      return api<{ text: string }>("/api/artifact?" + query, { signal });
    },
  });
  const { loaded, failure } = resource;
  if (
    failure?.identity === identity &&
    (failure.frame === seq ||
      (seq !== undefined &&
        failure.frame !== undefined &&
        failure.frame <= seq))
  )
    return <p className="muted">{failure.message}</p>;
  // Keep an earlier verified frame while loading forward, but never expose
  // future evidence when seeking backward or switching Worker/artifact.
  const value =
    loaded?.identity === identity &&
    (seq === undefined || (loaded.frame !== undefined && loaded.frame <= seq))
      ? loaded.value.text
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
