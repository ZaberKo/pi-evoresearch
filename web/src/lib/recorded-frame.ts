import type { Snapshot } from "@evo/protocol";

export interface RecordedFrame {
  seq: number;
  timeline: boolean;
}

/** Live snapshots use the Supervisor's local sequence for saved resources. */
export function recordedFrame(snapshot: Snapshot): RecordedFrame {
  return snapshot.timeline_event === undefined
    ? { seq: snapshot.as_of_seq, timeline: false }
    : { seq: snapshot.timeline_event, timeline: true };
}

export function recordedParams(frame?: RecordedFrame): Record<string, string> {
  if (!frame) return {};
  const params: Record<string, string> = { as_of: String(frame.seq) };
  if (frame.timeline) params.timeline = "1";
  return params;
}
