import { useId, useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import {
  compileMetricFilter,
  insertMetricCompletion,
  metricCompletions,
  type FilterMetric,
  type MetricFilter,
} from "@evo/domain/population-filter";
import { Button, IconButton } from "@/components/ui";

export function MetricFilterField({
  metrics,
  example,
  applied,
  searching,
  onApply,
}: {
  metrics: readonly FilterMetric[];
  example: string;
  applied: MetricFilter | null;
  searching: boolean;
  onApply: (filter: MetricFilter | null) => void;
}) {
  const [draft, setDraft] = useState(applied?.expression ?? "");
  const [error, setError] = useState("");
  const [caret, setCaret] = useState<number | null>(draft.length);
  const [suggesting, setSuggesting] = useState(false);
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLUListElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const id = useId();
  const available =
    caret === null ? null : metricCompletions(metrics, draft, caret);
  const choices = available?.choices ?? [];
  const open = suggesting && choices.length > 0;
  const selected = Math.min(index, choices.length - 1);
  const appliedExpression = applied?.expression ?? "";
  const dirty = draft.trim() !== appliedExpression;

  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    input.current?.setSelectionRange(
      pendingCaret.current,
      pendingCaret.current,
    );
    pendingCaret.current = null;
  });

  useLayoutEffect(() => {
    const list = menu.current;
    const option = list?.children[selected];
    if (!open || !list || !(option instanceof HTMLElement)) return;
    const top = option.offsetTop;
    const bottom = top + option.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight)
      list.scrollTop = bottom - list.clientHeight;
  }, [open, selected, choices.length]);

  function accept(choice: number) {
    const option = choices[choice];
    if (!available || !option) return;
    const { value, cursor } = insertMetricCompletion(
      draft,
      available,
      option.value,
    );
    input.current?.focus();
    setDraft(value);
    pendingCaret.current = cursor;
    setCaret(cursor);
    setError("");
    setSuggesting(false);
  }

  return (
    <form
      className="population-metric-filter"
      onSubmit={(event) => {
        event.preventDefault();
        if (searching) return;
        setSuggesting(false);
        try {
          const filter = compileMetricFilter(draft, metrics);
          setDraft(filter?.expression ?? "");
          setError("");
          onApply(filter);
        } catch (error) {
          setError((error as Error).message);
          input.current?.focus();
        }
      }}
    >
      <div className="population-metric-input">
        <input
          ref={input}
          autoFocus
          type="text"
          role="combobox"
          aria-label="Metric expression"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? id + "-metrics" : undefined}
          aria-activedescendant={open ? id + "-metric-" + selected : undefined}
          aria-describedby={id + "-hint"}
          aria-invalid={Boolean(error)}
          placeholder={example ? "e.g. " + example : "Metric expression"}
          value={draft}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => {
            const { value, selectionStart, selectionEnd } = event.currentTarget;
            setDraft(value);
            setCaret(selectionStart === selectionEnd ? selectionStart : null);
            setError("");
            setIndex(0);
            setSuggesting(value.trim().length > 0);
          }}
          onSelect={(event) => {
            const { selectionStart, selectionEnd } = event.currentTarget;
            const next =
              selectionStart === selectionEnd ? selectionStart : null;
            if (next !== caret) {
              setCaret(next);
              setIndex(0);
            }
          }}
          onBlur={() => setSuggesting(false)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (
              choices.length &&
              (event.key === "ArrowDown" || event.key === "ArrowUp")
            ) {
              event.preventDefault();
              const next = event.key === "ArrowDown" ? 1 : -1;
              setIndex(
                open
                  ? (selected + next + choices.length) % choices.length
                  : next > 0
                    ? 0
                    : choices.length - 1,
              );
              setSuggesting(true);
            } else if (
              open &&
              (event.key === "Enter" ||
                (event.key === "Tab" && !event.shiftKey))
            ) {
              event.preventDefault();
              accept(selected);
            } else if (event.key === "Escape" && (open || dirty)) {
              event.preventDefault();
              event.stopPropagation();
              setSuggesting(false);
              if (!open) {
                setDraft(appliedExpression);
                setCaret(appliedExpression.length);
                pendingCaret.current = appliedExpression.length;
                setError("");
              }
            }
          }}
        />
        {(draft || applied) && (
          <IconButton
            className="population-metric-clear"
            icon={X}
            label="Clear metric filter"
            size="sm"
            disabled={searching}
            onClick={() => {
              setDraft("");
              setCaret(0);
              setError("");
              setSuggesting(false);
              onApply(null);
              input.current?.focus();
            }}
          />
        )}
      </div>
      <Button
        type="submit"
        variant={dirty ? "primary" : "default"}
        disabled={searching}
      >
        {searching ? "Searching…" : "Apply"}
      </Button>
      <div className="population-metric-hint" id={id + "-hint"}>
        {error ? (
          <span role="alert">{error}</span>
        ) : (
          <>
            {available && (
              <span>
                {open ? (
                  <>
                    <kbd>Tab</kbd> insert metric
                  </>
                ) : (
                  <>
                    <kbd>↓</kbd> browse metrics
                  </>
                )}
              </span>
            )}
            <span>
              <kbd>&amp;&amp;</kbd> both
            </span>
            <span>
              <kbd>||</kbd> either
            </span>
            <span>
              <kbd>!</kbd> not
            </span>
          </>
        )}
        {dirty && applied && (
          <span
            className="population-metric-applied"
            title={applied.expression}
          >
            Applied <code>{applied.expression}</code>
          </span>
        )}
      </div>
      {open && (
        <ul
          ref={menu}
          className="population-metric-suggestions"
          id={id + "-metrics"}
          role="listbox"
          aria-label="Numeric metrics"
          onMouseDown={(event) => event.preventDefault()}
        >
          {choices.map((choice, i) => (
            <li
              key={choice.key}
              id={id + "-metric-" + i}
              role="option"
              aria-selected={selected === i}
              onClick={() => accept(i)}
            >
              <code>{choice.value}</code>
              <small className={`metric-label metric-${choice.source}`}>
                {choice.source === "primary" ? "Primary" : "Auxiliary"}
              </small>
            </li>
          ))}
        </ul>
      )}
    </form>
  );
}
