import type { ActivityItem, AgentTrailStatus } from "./domain";
import { useCopy } from "../../i18n/LanguageProvider";
import { cn } from "./cn";

/**
 * Right-hand AgentTrail activity feed. Linked activities jump to their step;
 * unlinked ones explain why they cannot. When AgentTrail is unavailable the
 * feed shows the reason and a retry, while the rest of the page stays usable.
 */
export function ActivityRail({
  feedTitle,
  activities,
  agentTrail,
  stepIds,
  focusedStepId,
  onJumpToStep,
  onClearStepFocus,
  onRetryAgentTrail,
  retrying = false,
  retryFeedback,
}: {
  feedTitle: string;
  activities: readonly ActivityItem[];
  agentTrail: AgentTrailStatus;
  stepIds: ReadonlySet<string>;
  /** Step the graph currently focuses; the rail then lists only that step's activities. */
  focusedStepId: string | null;
  onJumpToStep: (stepId: string) => void;
  onClearStepFocus: () => void;
  onRetryAgentTrail: () => void;
  retrying?: boolean;
  retryFeedback?: string | undefined;
}) {
  const t = useCopy();
  const reasons = {
    unlinked: t(
      "暂无可安全关联到此步骤的 AgentTrail 活动。",
      "No AgentTrail activity could be linked to this step.",
    ),
    remote: t(
      "AgentTrail 无法读取远程环境的活动；任务与评审仍可查看。",
      "AgentTrail activity from remote environments is not available here. Tasks and reviews remain available.",
    ),
    not_connected: t(
      "无法读取该工作区的本机 AgentTrail 活动。任务、T3 记录和评审仍可查看。",
      "Local AgentTrail activity for this workspace is unavailable. Tasks, T3 records and reviews remain available.",
    ),
  };
  const focusedActivities =
    focusedStepId !== null
      ? activities.filter((activity) => activity.stepId === focusedStepId)
      : activities;
  const focusedUnlinked =
    agentTrail.available &&
    focusedStepId !== null &&
    activities.some((activity) => activity.kind === "agenttrail") &&
    !focusedActivities.some((activity) => activity.kind === "agenttrail");
  const reason = focusedUnlinked
    ? reasons.unlinked
    : !agentTrail.available
      ? ((agentTrail.reasonCode && reasons[agentTrail.reasonCode]) ??
        agentTrail.reason ??
        t("AgentTrail 暂不可用", "AgentTrail is unavailable"))
      : undefined;

  return (
    <aside className="flex w-full shrink-0 flex-col border-t border-[#2A384B] bg-[#0D1524] xl:w-[300px] xl:border-t-0 xl:border-l">
      <div className="flex items-center justify-between px-5 pt-5">
        <h3 className="text-sm font-medium text-[#F3F4F7]">
          {focusedStepId !== null ? t("已聚焦步骤活动", "Focused step activity") : feedTitle}
        </h3>
        {focusedStepId !== null ? (
          <button
            type="button"
            onClick={onClearStepFocus}
            className="rounded-md border border-[#2A384B] px-3 py-1 text-xs text-[#F3F4F7] hover:bg-[#16233A]"
          >
            {t("查看全部活动", "View all activity")}
          </button>
        ) : null}
      </div>
      {reason !== undefined ? (
        <div className="mx-5 mt-3 rounded-lg border border-amber-400/50 bg-amber-400/10 p-3 text-sm text-amber-200">
          <p>{reason}</p>
          <button
            type="button"
            onClick={onRetryAgentTrail}
            disabled={retrying}
            className="mt-2 rounded-md border border-[#2A384B] px-3 py-1 text-xs text-[#F3F4F7] hover:bg-[#16233A]"
          >
            {retrying
              ? t("正在重试 AgentTrail…", "Retrying AgentTrail…")
              : t("重试 AgentTrail", "Retry AgentTrail")}
          </button>
        </div>
      ) : null}
      <div role="status" aria-live="polite">
        {retryFeedback && <p className="mx-5 mt-2 text-sm text-[#C4D2DF]">{retryFeedback}</p>}
      </div>
      <ol className="m-0 mt-2 shrink-0 list-none px-5 pb-5">
        {focusedActivities.length === 0 ? (
          <li className="pt-2 text-xs text-[#9AA8BC]">
            {t("该步骤暂无活动", "No activity for this step yet")}
          </li>
        ) : null}
        {focusedActivities.map((activity) => {
          const linked = activity.stepId !== null && stepIds.has(activity.stepId);
          return (
            <li key={activity.id} className="relative flex gap-3 py-3 pl-1">
              <span
                className={cn(
                  "task-activity-dot h-2.5 w-2.5 shrink-0 rounded-full",
                  activity.kind === "conversation" ? "bg-cyan-300" : "bg-[#23272F]",
                )}
              />
              <div className="min-w-0 flex-1">
                {linked ? (
                  <button
                    type="button"
                    data-activity-id={activity.id}
                    data-step-id={activity.stepId}
                    onClick={() => onJumpToStep(activity.stepId as string)}
                    className="text-left text-sm font-medium text-[#F3F4F7] hover:text-cyan-300"
                  >
                    {activity.title}
                  </button>
                ) : (
                  <span
                    data-activity-id={activity.id}
                    className="cursor-default text-left text-sm font-medium text-[#F3F4F7]"
                  >
                    {activity.title}
                    <span className="ml-2 text-xs text-[#9AA8BC]">
                      {t("活动未关联步骤", "Activity is not linked to a step")}
                    </span>
                    {agentTrail.available && (
                      <button
                        type="button"
                        disabled={retrying}
                        onClick={onRetryAgentTrail}
                        className="product-button ml-2"
                      >
                        {t("重试关联", "Retry linking")}
                      </button>
                    )}
                  </span>
                )}
                <p className="mt-0.5 text-xs text-[#9AA8BC]">
                  {activity.time} · {activity.kind === "agenttrail" ? "AgentTrail" : "T3"} ·{" "}
                  {activity.actor}
                  {activity.attempt !== undefined &&
                    ` · ${t("第 {attempt} 次尝试", "Attempt {attempt}", { attempt: activity.attempt })}`}
                </p>
              </div>
            </li>
          );
        })}
      </ol>
    </aside>
  );
}

export function StepExecutionActivity({ activities }: { activities: readonly ActivityItem[] }) {
  const t = useCopy();
  const native = activities.filter((item) => item.kind === "step");
  const latest = native.reduce<ActivityItem | undefined>(
    (latest, item) => (!latest || item.time > latest.time ? item : latest),
    undefined,
  );
  const active = native.filter((item) => item.active);
  if (!latest) return null;
  return (
    <div className="space-y-1 px-4 py-3 text-sm text-[#C4D2DF]">
      {active.map((item) => (
        <p key={item.id}>
          {item.title} · <time dateTime={item.time}>{item.time}</time>
        </p>
      ))}
      <p>
        {t("最近 T3 活动", "Latest T3 activity")} · {latest.title} ·{" "}
        <time dateTime={latest.time}>{latest.time}</time>
      </p>
    </div>
  );
}
