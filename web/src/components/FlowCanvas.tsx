import clsx from "clsx";
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  type Edge,
  type Node,
  type ReactFlowProps,
} from "@xyflow/react";
import {
  useCallback,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { NodeChange } from "@xyflow/react";
import { useTheme } from "@/theme/theme";

type Size = { width: number; height: number };

/** Controlled nodes must carry React Flow's measurements across snapshot updates. */
export function useMeasuredNodes<N extends Node>(nodes: N[]) {
  const [measurements, setMeasurements] = useState<Record<string, Size>>({});
  const onNodesChange = useCallback((changes: NodeChange<N>[]) => {
    setMeasurements((current) => {
      let next = current;
      for (const change of changes) {
        if (change.type !== "dimensions" || !change.dimensions) continue;
        const previous = current[change.id];
        if (
          previous?.width === change.dimensions.width &&
          previous?.height === change.dimensions.height
        )
          continue;
        if (next === current) next = { ...current };
        next[change.id] = change.dimensions;
      }
      return next;
    });
  }, []);
  return {
    nodes: nodes.map((node) => ({ ...node, measured: measurements[node.id] })),
    onNodesChange,
  };
}

/** Enter/Space on a focused node behaves like a click. */
export function activateFocusedNode(
  event: KeyboardEvent,
  onActivate: (id: string) => void,
) {
  const target =
    event.target instanceof Element
      ? event.target.closest<HTMLElement>(".react-flow__node")
      : null;
  if (target && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();
    onActivate(target.dataset.id!);
  }
}

/** Read-only React Flow canvas shared by the delegation and inheritance views. */
export function FlowCanvas<N extends Node, E extends Edge = Edge>({
  className,
  label,
  children,
  ...props
}: ReactFlowProps<N, E> & {
  className?: string;
  label?: string;
  children?: ReactNode;
}) {
  const [theme] = useTheme();
  return (
    <div className={clsx("flow-frame tree-canvas", className)} aria-label={label}>
      <ReactFlow<N, E>
        fitView
        minZoom={0.2}
        maxZoom={1.6}
        nodesDraggable={false}
        nodesConnectable={false}
        proOptions={{ hideAttribution: true }}
        colorMode={theme}
        {...props}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.3} />
        <Controls showInteractive={false} />
        <MiniMap
          pannable
          zoomable
          nodeBorderRadius={8}
          style={{ width: 168, height: 112 }}
          nodeClassName={(node) => (node.selected ? "minimap-selected" : "")}
        />
        {children}
      </ReactFlow>
    </div>
  );
}
