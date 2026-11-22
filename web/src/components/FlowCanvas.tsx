import clsx from "clsx";
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  useNodesInitialized,
  useReactFlow,
  useStore,
  type Edge,
  type Node,
  type ReactFlowProps,
} from "@xyflow/react";
import {
  useCallback,
  useEffect,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { NodeChange } from "@xyflow/react";
import { useTheme } from "@/theme/theme";

type Size = { width: number; height: number };
const flowFitOptions = { padding: 0.16, maxZoom: 1 };

/** Fit when the graph or available space changes, preserving pan/zoom during live updates. */
function FitCanvas({
  layout,
  fitNodes,
}: {
  layout: string;
  fitNodes?: (node: Node) => boolean;
}) {
  const initialized = useNodesInitialized();
  const width = useStore((state) => state.width);
  const height = useStore((state) => state.height);
  const { fitView, getNodes } = useReactFlow();
  useEffect(() => {
    if (!initialized || !width || !height) return;
    const frame = requestAnimationFrame(() => {
      void fitView(
        fitNodes
          ? { ...flowFitOptions, nodes: getNodes().filter(fitNodes) }
          : flowFitOptions,
      );
    });
    return () => cancelAnimationFrame(frame);
  }, [initialized, layout, width, height, fitView, getNodes, fitNodes]);
  return null;
}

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
    measurements,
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
    event.target instanceof HTMLElement &&
    event.target.classList.contains("react-flow__node")
      ? event.target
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
  fitNodes,
  staticGrid = false,
  ...props
}: ReactFlowProps<N, E> & {
  className?: string;
  label?: string;
  children?: ReactNode;
  fitNodes?: (node: Node) => boolean;
  staticGrid?: boolean;
}) {
  const [theme] = useTheme();
  return (
    <div
      className={clsx(
        "flow-frame tree-canvas",
        { "static-grid": staticGrid },
        className,
      )}
      aria-label={label}
    >
      <ReactFlow<N, E>
        fitView={!fitNodes}
        fitViewOptions={flowFitOptions}
        minZoom={0.2}
        maxZoom={1.6}
        nodesDraggable={false}
        nodesConnectable={false}
        proOptions={{ hideAttribution: true }}
        colorMode={theme}
        {...props}
      >
        {!staticGrid && (
          <Background variant={BackgroundVariant.Dots} gap={20} size={1.3} />
        )}
        <Controls showInteractive={false} fitViewOptions={flowFitOptions} />
        <MiniMap
          pannable
          zoomable
          nodeBorderRadius={8}
          style={{ width: 168, height: 112 }}
          nodeClassName={(node) => (node.selected ? "minimap-selected" : "")}
        />
        <FitCanvas
          fitNodes={fitNodes}
          layout={
            props.nodes
              ?.map(
                (node) =>
                  `${node.id}:${node.position.x}:${node.position.y}:${node.measured?.width}:${node.measured?.height}`,
              )
              .join(",") ?? ""
          }
        />
        {children}
      </ReactFlow>
    </div>
  );
}
