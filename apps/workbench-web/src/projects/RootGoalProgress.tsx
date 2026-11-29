import { rootStatus } from "./RootGoalContent";

export function RootGoalProgress({ steps, selectedStepId, onSelectStep }: {
  steps: Record<string, unknown>[];
  selectedStepId?: string | undefined;
  onSelectStep?: (stepId: string) => void;
}) {
  const nodes = steps.map((step, index) => ({
    id: String(step.stepId ?? step.id ?? index),
    title: String(step.title ?? step.name ?? `子任务 ${index + 1}`),
    executor: String(step.executor ?? step.nodeId ?? "团队岗位"),
    status: String(step.status ?? "pending"),
    dependencies: Array.isArray(step.dependsOn) ? step.dependsOn.map(String) : [],
  }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const depths = new Map<string, number>();
  const depth = (id: string, visited = new Set<string>()): number => {
    if (visited.has(id)) return 0;
    if (depths.has(id)) return depths.get(id)!;
    const node = byId.get(id);
    if (!node?.dependencies.length) return 0;
    const next = new Set(visited).add(id);
    const result = 1 + Math.max(...node.dependencies.map((dependency) => depth(dependency, next)));
    depths.set(id, result);
    return result;
  };
  const columns = new Map<number, typeof nodes>();
  for (const node of nodes) {
    const column = depth(node.id);
    columns.set(column, [...(columns.get(column) ?? []), node]);
  }
  return (
    <div className="root-goal-graph" aria-label="子任务依赖图">
      {[...columns]
        .sort(([left], [right]) => left - right)
        .map(([column, entries]) => (
          <ol key={column} className="root-goal-graph-column">
            {entries.map((node) => (
              <li key={node.id} className="root-goal-graph-node">
                <button type="button" aria-label={`查看${node.title}`}
                  aria-pressed={selectedStepId === node.id} onClick={() => onSelectStep?.(node.id)}>
                <strong>{node.title}</strong>
                <span>
                  {node.executor} · {rootStatus(node.status)}
                </span>
                {node.dependencies.length > 0 && (
                  <small>
                    前置 · {node.dependencies.map((id) => byId.get(id)?.title ?? id).join("、")}
                  </small>
                )}
                </button>
              </li>
            ))}
          </ol>
        ))}
    </div>
  );
}
