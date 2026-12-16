import clsx from "clsx";
import {
  Background,
  BackgroundVariant,
  ControlButton,
  Controls,
  MiniMap,
  ReactFlow,
  useNodesInitialized,
  useOptionsStore,
  useReactFlow,
  useViewportStore,
  type Edge,
  type MiniMapProps,
  type Node,
  type OnNodesChange,
  type ReactFlowProps,
} from "@xyflow/react";
import { Minus, Plus, Scan } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { useTheme } from "@/theme/theme";

type Size = { width: number; height: number };
const flowFitOptions = { padding: "7%", maxZoom: 1 } as const;

function FlowControls() {
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const minZoom = useOptionsStore((state) => state.minZoom);
  const maxZoom = useOptionsStore((state) => state.maxZoom);
  const atMin = useViewportStore((state) => state.transform[2] <= minZoom);
  const atMax = useViewportStore((state) => state.transform[2] >= maxZoom);
  const labels = useOptionsStore((state) => state.ariaLabelConfig);
  const zoomInLabel = labels["controls.zoomIn.ariaLabel"];
  const zoomOutLabel = labels["controls.zoomOut.ariaLabel"];
  const fitLabel = labels["controls.fitView.ariaLabel"];
  return (
    <Controls showZoom={false} showFitView={false} showInteractive={false}>
      <ControlButton
        className="react-flow__controls-zoomin"
        aria-label={zoomInLabel}
        title={zoomInLabel}
        disabled={atMax}
        onClick={() => void zoomIn()}
      >
        <Plus aria-hidden />
      </ControlButton>
      <ControlButton
        className="react-flow__controls-zoomout"
        aria-label={zoomOutLabel}
        title={zoomOutLabel}
        disabled={atMin}
        onClick={() => void zoomOut()}
      >
        <Minus aria-hidden />
      </ControlButton>
      <ControlButton
        className="react-flow__controls-fitview"
        aria-label={fitLabel}
        title={fitLabel}
        onClick={() => void fitView(flowFitOptions)}
      >
        <Scan aria-hidden />
      </ControlButton>
    </Controls>
  );
}

/** Fit when the graph or available space changes, preserving pan/zoom during live updates. */
function FitCanvas({
  layout,
  fitNodes,
}: {
  layout: string;
  fitNodes?: (node: Node) => boolean;
}) {
  const initialized = useNodesInitialized();
  const width = useViewportStore((state) => state.width);
  const height = useViewportStore((state) => state.height);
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
export function useNodeMeasurements<N extends Node>() {
  const [measurements, setMeasurements] = useState<Record<string, Size>>({});
  const onNodesChange = useCallback<OnNodesChange<N>>((changes) => {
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
  return { measurements, onNodesChange };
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
  canvasRef,
  children,
  fitNodes,
  staticGrid = false,
  layoutKey,
  minimapNode,
  ...props
}: ReactFlowProps<N, E> & {
  className?: string;
  label?: string;
  canvasRef?: Ref<HTMLDivElement>;
  children?: ReactNode;
  fitNodes?: (node: Node) => boolean;
  staticGrid?: boolean;
  layoutKey?: string;
  minimapNode?: MiniMapProps<N>["nodeComponent"];
}) {
  const [theme] = useTheme();
  const layout = useMemo(
    () =>
      layoutKey ??
      props.nodes
        ?.map(
          (node) =>
            `${node.id}:${node.position.x}:${node.position.y}:${node.measured?.width}:${node.measured?.height}`,
        )
        .join(",") ??
      "",
    [layoutKey, props.nodes],
  );
  return (
    <div
      ref={canvasRef}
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
        forceColorMode={theme}
        {...props}
      >
        {!staticGrid && (
          <Background variant={BackgroundVariant.Dots} gap={20} size={1.3} />
        )}
        <FlowControls />
        <MiniMap
          pannable
          zoomable
          nodeComponent={minimapNode}
          nodeBorderRadius={8}
          style={{ width: 168, height: 112 }}
          nodeClassName={(node) => (node.selected ? "minimap-selected" : "")}
        />
        <FitCanvas fitNodes={fitNodes} layout={layout} />
        {children}
      </ReactFlow>
    </div>
  );
}
