import { ViewportPortal } from "@xyflow/react";
import clsx from "clsx";
import { memo } from "react";

export type OverviewCard = {
  id: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

export const PopulationOverview = memo(function PopulationOverview({
  cards,
  frontier,
  selected,
  onSelect,
}: {
  cards: OverviewCard[];
  frontier: ReadonlySet<string>;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  function open(target: EventTarget) {
    if (target instanceof SVGRectElement && target.dataset.id)
      onSelect(target.dataset.id);
  }

  return (
    <ViewportPortal>
      <svg
        className="population-overview"
        width="1"
        height="1"
        onClick={(event) => open(event.target)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            open(event.target);
          }
        }}
      >
        {cards.map(({ id, label, ...rect }) => (
          <rect
            key={id}
            {...rect}
            rx={10}
            data-id={id}
            tabIndex={0}
            role="button"
            aria-label={label}
            className={clsx(
              "population-overview-card",
              (id === "baseline" || frontier.has(id) || selected === id) &&
                "accent",
            )}
          />
        ))}
      </svg>
    </ViewportPortal>
  );
});
