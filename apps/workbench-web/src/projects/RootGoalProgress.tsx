import { rootStatus } from "./RootGoalContent";
import { useCopy } from "../i18n/LanguageProvider";

export function RootGoalProgress({
  steps,
  selectedStepId,
  onSelectStep,
}: {
  steps: Record<string, unknown>[];
  selectedStepId?: string | undefined;
  onSelectStep?: (stepId: string) => void;
}) {
  const t = useCopy();
  const nodes = steps.map((step, index) => ({
    id: String(step.stepId ?? step.id ?? index),
    title: String(
      step.title ?? step.name ?? t("子任务 {count}", "Subtask {count}", { count: index + 1 }),
    ),
    executor: String(step.executor ?? step.nodeId ?? t("团队岗位", "Team role")),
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
    <div className="root-goal-graph" aria-label={t("子任务依赖图", "Subtask dependency graph")}>
      {[...columns]
        .sort(([left], [right]) => left - right)
        .map(([column, entries]) => (
          <ol key={column} className="root-goal-graph-column">
            {entries.map((node) => (
              <li
                key={node.id}
                className={`grid gap-2 rounded-[14px] border bg-[#162335] [overflow-wrap:anywhere] ${selectedStepId === node.id ? "border-[#35d5eb]" : "border-[#35d5eb66]"}`}
              >
                <button
                  type="button"
                  aria-label={t("查看{title}", "View {title}", { title: node.title })}
                  className="grid w-full cursor-pointer gap-2 rounded-[inherit] border-0 bg-transparent p-6 text-left text-inherit outline-offset-4 focus-visible:outline-2 focus-visible:outline-[#35d5eb]"
                  aria-pressed={selectedStepId === node.id}
                  onClick={() => onSelectStep?.(node.id)}
                >
                  <strong className="text-[23px]">{node.title}</strong>
                  <span className="text-[var(--product-muted)]">
                    {node.executor} · {rootStatus(node.status, t)}
                  </span>
                  {node.dependencies.length > 0 && (
                    <small>
                      {t("前置 · {steps}", "Prerequisites · {steps}", {
                        steps: node.dependencies
                          .map((id) => byId.get(id)?.title ?? id)
                          .join(t("、", ", ")),
                      })}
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
