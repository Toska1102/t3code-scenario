import { useId } from "react";
import { useCopy } from "../../i18n/LanguageProvider";
import { graphLayout } from "./graph";
import type { StepStatus, TaskGraph } from "./domain";
import { cn } from "./cn";

const NODE_W = 306;
const NODE_H = 104;
const GAP_X = 382;
const GAP_Y = 120;
const PAD = 56;
const RIGHT_PAD = 53;

const STATUS_STYLE: Record<StepStatus, string> = {
  done: "border-success text-foreground",
  running: "border-accent text-foreground",
  failed: "border-destructive text-foreground",
  blocked: "border-warning text-foreground",
  "waiting-input": "border-warning text-foreground",
  "waiting-review": "border-warning text-foreground",
  cancelled: "border-border text-muted-foreground",
  pending: "border-border text-muted-foreground",
};

function StepNodeView({
  step,
  x,
  y,
  selected,
  onSelect,
  canvasWidth,
  nodeWidth,
  nodeHeight,
}: {
  step: TaskGraph["steps"][number];
  x: number;
  y: number;
  selected: boolean;
  onSelect: (stepId: string) => void;
  canvasWidth: number;
  nodeWidth: number;
  nodeHeight: number;
}) {
  const t = useCopy();
  const statusId = useId();
  const statuses: Record<StepStatus, string> = {
    done: t("已完成", "Completed"),
    running: t("进行中", "Running"),
    failed: t("失败", "Failed"),
    blocked: t("等待前置步骤", "Waiting for dependencies"),
    pending: t("待开始", "Pending"),
    "waiting-input": t("等待补充信息", "Waiting for input"),
    "waiting-review": t("待评审", "Awaiting review"),
    cancelled: t("已取消", "Cancelled"),
  };
  const kind =
    step.kind === "humanReview"
      ? t("真人评审", "Human review")
      : step.kind === "delivery"
        ? t("正式交付", "Formal delivery")
        : step.kind === "execution"
          ? t("Agent 执行", "Agent execution")
          : "";
  return (
    <button
      type="button"
      data-step-id={step.id}
      aria-pressed={selected}
      aria-label={t("查看{step}", "View {step}", { step: step.title })}
      aria-describedby={statusId}
      data-selected={selected ? "true" : "false"}
      data-status={step.status}
      onClick={() => onSelect(step.id)}
      style={{
        left: `${(x / canvasWidth) * 100}%`,
        top: y,
        width: `${(nodeWidth / canvasWidth) * 100}%`,
        height: nodeHeight,
      }}
      className={cn(
        "task-step-node absolute rounded-xl border px-6 py-3 text-left aria-pressed:ring-2 aria-pressed:ring-(--product-accent)",
        STATUS_STYLE[step.status],
      )}
    >
      <span className="block truncate text-sm font-medium">{step.title}</span>
      <span id={statusId} className="mt-1.5 flex gap-1.5 text-xs text-muted-foreground">
        <span className="min-w-0 truncate">
          {[kind, step.agentName].filter(Boolean).join(" · ")}
        </span>
        <span className="shrink-0">{statuses[step.status]}</span>
      </span>
      {step.expectedOutput && (
        <span className="mt-1 block truncate text-xs text-muted-foreground">
          {step.expectedOutput}
        </span>
      )}
    </button>
  );
}

export function StepGraph({
  graph,
  selectedStepId,
  onSelectStep,
  compact = false,
}: {
  graph: TaskGraph;
  selectedStepId: string | null;
  onSelectStep: (stepId: string) => void;
  compact?: boolean;
}) {
  const nodeWidth = compact ? 164 : NODE_W;
  const nodeHeight = compact ? 70 : NODE_H;
  const gapX = compact ? 52 : GAP_X;
  const gapY = compact ? 26 : GAP_Y;
  const pad = compact ? 24 : PAD;
  const rightPad = compact ? 24 : RIGHT_PAD;
  const arrowId = useId();
  const layout = graphLayout(graph);
  const lanesByLayer = new Map<number, number>();
  for (const node of layout.nodes) {
    lanesByLayer.set(node.layer, Math.max(lanesByLayer.get(node.layer) ?? 0, node.lane + 1));
  }
  const maxLanes = Math.max(1, ...lanesByLayer.values());
  const blockHeight = (lanes: number) => lanes * nodeHeight + Math.max(0, lanes - 1) * gapY;
  const totalHeight = Math.max(compact ? 168 : 506, blockHeight(maxLanes) + pad * 2);
  const totalWidth = Math.max(
    compact ? 320 : 1791,
    pad + rightPad + layout.layerCount * nodeWidth + Math.max(0, layout.layerCount - 1) * gapX,
  );

  const positionOf = new Map(
    layout.nodes.map((node) => {
      const lanes = lanesByLayer.get(node.layer) ?? 1;
      const x =
        layout.layerCount === 1
          ? (totalWidth - nodeWidth) / 2
          : pad +
            (node.layer / (layout.layerCount - 1)) * (totalWidth - pad - rightPad - nodeWidth);
      const y =
        pad + (totalHeight - pad * 2 - blockHeight(lanes)) / 2 + node.lane * (nodeHeight + gapY);
      return [node.step.id, { x, y }] as const;
    }),
  );

  return (
    <div
      className={cn(
        "task-step-graph relative flex-1 overflow-auto bg-inset",
        compact && "task-step-graph-compact",
      )}
      style={{
        minHeight: Math.min(totalHeight, compact ? 320 : 760),
        maxHeight: compact ? 320 : 760,
      }}
    >
      <div
        className="relative h-full w-full"
        style={{
          minWidth: compact ? totalWidth : Math.round((totalWidth * 1000) / 1791),
          width: compact ? totalWidth : undefined,
          marginInline: compact ? "auto" : undefined,
          height: totalHeight,
        }}
      >
        <svg
          className="absolute inset-0"
          width="100%"
          height={totalHeight}
          viewBox={`0 0 ${totalWidth} ${totalHeight}`}
          preserveAspectRatio="none"
          aria-hidden
        >
          <defs>
            <marker
              id={arrowId}
              viewBox="0 0 14 16"
              refX="12"
              refY="8"
              markerWidth="14"
              markerHeight="16"
              markerUnits="userSpaceOnUse"
              orient="auto"
            >
              <path
                d="M2 2 12 8 2 14"
                fill="none"
                stroke="var(--product-success)"
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </marker>
          </defs>
          {layout.edges.map(({ from, to }) => {
            const source = positionOf.get(from.step.id);
            const target = positionOf.get(to.step.id);
            if (!source || !target) return null;
            const x1 = source.x + nodeWidth;
            const y1 = source.y + nodeHeight / 2;
            const x2 = target.x - 8;
            const y2 = target.y + nodeHeight / 2;
            const mid = (x1 + x2) / 2;
            return (
              <path
                key={`${from.step.id}-${to.step.id}`}
                d={`M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`}
                fill="none"
                stroke="var(--product-success)"
                strokeWidth={3}
                strokeLinecap="round"
                markerEnd={`url(#${arrowId})`}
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
              nodeWidth={nodeWidth}
              nodeHeight={nodeHeight}
              selected={selectedStepId === node.step.id}
              onSelect={onSelectStep}
            />
          );
        })}
      </div>
    </div>
  );
}
