import { useLayoutEffect, useState } from "react";

/** Match SVG coordinates to CSS pixels so wider layouts do not magnify labels. */
export function useChartWidth() {
  const [element, ref] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(660);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => {
      const width = element.clientWidth;
      if (width > 0) setWidth(Math.max(240, width));
    };
    // Use the card width before paint, then keep it in sync as the layout changes.
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return { element, ref, width };
}
