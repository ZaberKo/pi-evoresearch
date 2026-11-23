import { SendHorizontal } from "lucide-react";
import type { Dispatch, FormEvent, KeyboardEvent, SetStateAction } from "react";
import { Button, Select } from "@/components/ui";
import type { Research } from "@evo/protocol";
import { canAcceptResearcherInput } from "@evo/domain/research";
import { researcherSubmission } from "./researcher-submission";

export type DeliveryMode = "queue" | "steer";

export function ResearcherComposer({
  text,
  onTextChange,
  mode,
  onModeChange,
  readonly,
  research,
  viewerOnly,
  onSend,
  onError,
}: {
  text: string;
  onTextChange: Dispatch<SetStateAction<string>>;
  mode: DeliveryMode;
  onModeChange: (mode: DeliveryMode) => void;
  readonly: boolean;
  research: Pick<Research, "status" | "researcher_status">;
  viewerOnly: boolean;
  onSend: (command: string, args: Record<string, unknown>) => Promise<boolean>;
  onError: (message: string) => void;
}) {
  const stopped = research.status === "stopped";
  const failed = research.researcher_status === "failed";
  const apiError = research.researcher_status === "api_error";
  const paused = research.status === "paused";
  const disabled = readonly || !canAcceptResearcherInput(research);
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (!text.trim() || disabled) return;
    try {
      const submission = researcherSubmission(text, mode);
      void onSend(submission.command, submission.args).then((ok) => {
        // Another page can replace the shared draft while the send is pending.
        if (ok) onTextChange((current) => (current === text ? "" : current));
      });
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  };
  const shortcut = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) submit();
  };
  const hint = stopped
    ? "This research is stopped."
    : viewerOnly
      ? "Saved research is open for read-only inspection."
      : failed
        ? "Researcher failed. Fix the reported cause and run /evoresearch resume."
        : apiError
          ? "API error. Fix the API issue and run /evoresearch resume."
          : paused
            ? "Research is paused. Resume to continue the conversation."
            : research.researcher_status === "starting"
              ? "Researcher is starting."
              : mode === "queue"
                ? "Delivered after current work."
                : "Delivered at the next supported tool boundary.";
  return (
    <form className="composer" onSubmit={submit}>
      <label htmlFor="research-message" className="visually-hidden">
        Message Researcher
      </label>
      <textarea
        id="research-message"
        value={text}
        onChange={(e) => onTextChange(e.target.value)}
        onKeyDown={shortcut}
        placeholder={
          stopped
            ? "Research stopped · message input unavailable"
            : viewerOnly
              ? "Read-only viewer · message input unavailable"
              : failed
                ? "Researcher failed · message input unavailable"
                : apiError
                  ? "Researcher API error · message input unavailable"
                  : paused
                    ? "Research paused · message input unavailable"
                    : research.researcher_status === "starting"
                      ? "Researcher starting · message input unavailable"
                      : "Message Researcher, or /compact [instructions]…"
        }
        disabled={disabled}
        rows={3}
      />
      <div className="composer-footer">
        <Select
          className="composer-mode"
          aria-label="Message delivery"
          disabled={disabled}
          value={mode}
          onChange={(e) => onModeChange(e.target.value as DeliveryMode)}
        >
          <option value="queue">Queue</option>
          <option value="steer">Steer</option>
        </Select>
        <span className="muted composer-hint">
          {hint}
          {!disabled && <kbd>Ctrl ↵</kbd>}
        </span>
        <Button
          type="submit"
          variant="primary"
          size="sm"
          trailingIcon={SendHorizontal}
          disabled={disabled || !text.trim()}
        >
          Send message
        </Button>
      </div>
    </form>
  );
}
