import { graphLayout } from "./graph";
import type { StepStatus, TaskGraph } from "./domain";
import { cn } from "./cn";

const NODE_W = 306;
const NODE_H = 104;
const GAP_X = 382;
const GAP_Y = 120;
const PAD = 56;

const STATUS_STYLE: Record<StepStatus, string> = {
  done: "border-emerald-400/70 text-white",
  running: "border-cyan-300 text-white",
  failed: "border-red-400/80 text-white",
  blocked: "border-amber-400/70 text-white",
  pending: "border-[#2A384B] text-[#9AA8BC]",
};

function StepNodeView({
  step,
  x,
  y,
  selected,
  onSelect,
  canvasWidth,
}: {
  step: TaskGraph["steps"][number];
  x: number;
  y: number;
  selected: boolean;
  onSelect: (stepId: string) => void;
  canvasWidth: number;
}) {
  return (
    <button
      type="button"
      data-step-id={step.id}
      data-selected={selected ? "true" : "false"}
      onClick={() => onSelect(step.id)}
      style={{
        left: `${(x / canvasWidth) * 100}%`,
        top: y,
        width: `${(NODE_W / canvasWidth) * 100}%`,
        height: NODE_H,
      }}
      className={cn(
        "task-step-node absolute rounded-xl border bg-[#182635] px-6 py-4 text-left transition-colors",
        STATUS_STYLE[step.status],
        selected && "ring-2 ring-cyan-300",
      )}
    >
      <span className="block truncate text-sm font-medium">{step.title}</span>
      <span className="mt-1 block truncate text-xs text-[#9AA8BC]">
        {step.agentName} ·{" "}
        {step.status === "done"
          ? "已完成"
          : step.status === "running"
            ? "进行中"
            : step.status === "failed"
              ? "失败"
              : step.status === "blocked"
                ? "受阻"
                : "待开始"}
      </span>
    </button>
  );
}

export function StepGraph({
  graph,
  selectedStepId,
  onSelectStep,
}: {
  graph: TaskGraph;
  selectedStepId: string | null;
  onSelectStep: (stepId: string) => void;
}) {
  const layout = graphLayout(graph);
  const lanesByLayer = new Map<number, number>();
  for (const node of layout.nodes) {
    lanesByLayer.set(node.layer, Math.max(lanesByLayer.get(node.layer) ?? 0, node.lane + 1));
  }
  const maxLanes = Math.max(1, ...lanesByLayer.values());
  const blockHeight = (lanes: number) => lanes * NODE_H + Math.max(0, lanes - 1) * GAP_Y;
  const totalHeight = Math.max(506, blockHeight(maxLanes) + PAD * 2);
  const totalWidth = Math.max(
    1794,
    PAD * 2 + layout.layerCount * NODE_W + Math.max(0, layout.layerCount - 1) * GAP_X,
  );

  const positionOf = new Map(
    layout.nodes.map((node) => {
      const lanes = lanesByLayer.get(node.layer) ?? 1;
      const x =
        layout.layerCount === 1
          ? (totalWidth - NODE_W) / 2
          : PAD + (node.layer / (layout.layerCount - 1)) * (totalWidth - PAD * 2 - NODE_W);
      const y =
        PAD + (totalHeight - PAD * 2 - blockHeight(lanes)) / 2 + node.lane * (NODE_H + GAP_Y);
      return [node.step.id, { x, y }] as const;
    }),
  );

  return (
    <div
      className="task-step-graph relative flex-1 overflow-auto bg-[#0c1723]"
      style={{ minHeight: totalHeight }}
    >
      <div
        className="relative h-full w-full"
        style={{ minWidth: Math.min(totalWidth, 1000), height: totalHeight }}
      >
        <svg
          className="absolute inset-0"
          width="100%"
          height={totalHeight}
          viewBox={`0 0 ${totalWidth} ${totalHeight}`}
          preserveAspectRatio="none"
          aria-hidden
        >
          {layout.edges.map(({ from, to }) => {
            const source = positionOf.get(from.step.id);
            const target = positionOf.get(to.step.id);
            if (!source || !target) return null;
            const x1 = source.x + NODE_W;
            const y1 = source.y + NODE_H / 2;
            const x2 = target.x;
            const y2 = target.y + NODE_H / 2;
            const mid = (x1 + x2) / 2;
            return (
              <path
                key={`${from.step.id}-${to.step.id}`}
                d={`M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`}
                fill="none"
                stroke="#43b38e"
                strokeWidth={3}
                vectorEffect="non-scaling-stroke"
              />
            );
          })}
        </svg>
        {layout.nodes.map((node) => {
          const position = positionOf.get(node.step.id)!;
          return (
            <StepNodeView
              key={node.step.id}
              step={node.step}
              x={position.x}
              y={position.y}
              canvasWidth={totalWidth}
              selected={selectedStepId === node.step.id}
              onSelect={onSelectStep}
            />
          );
        })}
      </div>
    </div>
  );
}
