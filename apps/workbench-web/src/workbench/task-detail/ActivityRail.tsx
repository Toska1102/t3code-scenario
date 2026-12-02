import type { ReactNode, Ref } from "react";
import { useState } from "react";
import { useCopy } from "../../i18n/LanguageProvider";
import type { AttemptEvidence, stepAttemptEvidence } from "./attemptEvidence";
import type { ActivityItem, AgentTrailStatus } from "./domain";
import { cn } from "./cn";

export function ActivityRail({
  ref,
  feedTitle,
  activities,
  agentTrail,
  attemptDetails,
  attemptPicker,
  stepIds,
  focusedStepId,
  onJumpToStep,
  onClearStepFocus,
  steps,
  onRetryAgentTrail,
  retrying = false,
  retryFeedback,
}: {
  ref?: Ref<HTMLElement>;
  feedTitle?: string;
  activities: readonly ActivityItem[];
  agentTrail: AgentTrailStatus | undefined;
  attemptDetails?: ReturnType<typeof stepAttemptEvidence> | undefined;
  attemptPicker?: ReactNode;
  stepIds: ReadonlySet<string>;
  focusedStepId: string | null;
  onJumpToStep: (stepId: string) => void;
  onClearStepFocus: () => void;
  steps?: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  onRetryAgentTrail: () => void;
  retrying?: boolean;
  retryFeedback?: string | undefined;
}) {
  const t = useCopy();
  const [filterStepId, setFilterStepId] = useState("");
  const reason = agentTrailReason(agentTrail, t);
  const shown = filterStepId
    ? activities.filter((activity) => activity.stepId === filterStepId)
    : activities;

  return (
    <aside
      ref={ref}
      tabIndex={ref ? -1 : undefined}
      className="flex w-full shrink-0 flex-col border-t border-border bg-inset xl:w-[300px] xl:border-t-0 xl:border-l"
    >
      {(focusedStepId !== null || feedTitle) && (
        <div className="flex items-center justify-between px-5 pt-5">
          <h3 className="text-sm font-medium text-foreground">
            {focusedStepId !== null ? t("已聚焦步骤活动", "Focused step activity") : feedTitle}
          </h3>
          {focusedStepId !== null && (
            <button
              type="button"
              onClick={onClearStepFocus}
              className="rounded-md border border-border px-3 py-1 text-xs text-foreground hover:bg-hover"
            >
              {t("查看全部活动", "View all activity")}
            </button>
          )}
        </div>
      )}
      {attemptDetails && (
        <section className="mx-5 mt-3" aria-label={t("当前尝试", "Current attempt")}>
          {attemptDetails.attempt !== undefined && (
            <h4 className="text-sm font-medium">
              {t("第 {attempt} 次尝试", "Attempt {attempt}", { attempt: attemptDetails.attempt })}
            </h4>
          )}
          <AttemptExecution evidence={attemptDetails.current} />
          {agentTrail?.available && <LinkedAgentTrail />}
        </section>
      )}
      {reason !== undefined ? (
        <div className="mx-5 mt-3 rounded-lg border border-warning bg-[var(--product-warning-surface)] p-3 text-sm text-warning">
          <p>{reason}</p>
          <button
            type="button"
            onClick={onRetryAgentTrail}
            disabled={retrying}
            className="mt-2 rounded-md border border-border px-3 py-1 text-xs text-foreground hover:bg-hover"
          >
            {retrying
              ? t("正在重试 AgentTrail…", "Retrying AgentTrail…")
              : t("重试 AgentTrail", "Retry AgentTrail")}
          </button>
        </div>
      ) : null}
      <div role="status" aria-live="polite">
        {retryFeedback && <p className="mx-5 mt-2 text-sm text-foreground">{retryFeedback}</p>}
      </div>
      {steps && steps.length > 0 && (
        <div className="mx-5 mt-3">
          <select
            aria-label={t("按步骤筛选活动", "Filter activity by step")}
            value={filterStepId}
            onChange={(event) => setFilterStepId(event.currentTarget.value)}
            className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground"
          >
            <option value="">{t("全部活动", "All activity")}</option>
            {steps.map((step) => (
              <option key={step.id} value={step.id}>
                {step.title}
              </option>
            ))}
          </select>
        </div>
      )}
      <ol className="m-0 mt-2 shrink-0 list-none px-5 pb-5">
        {shown.length === 0 ? (
          <li className="pt-2 text-xs text-muted-foreground">
            {t("该步骤暂无活动", "No activity for this step yet")}
          </li>
        ) : null}
        {shown.map((activity) => {
          const linked = activity.stepId !== null && stepIds.has(activity.stepId);
          return (
            <li key={activity.id} className="relative flex gap-3 py-3 pl-1">
              <span
                className={cn(
                  "task-activity-dot h-2.5 w-2.5 shrink-0 rounded-full",
                  activity.kind === "conversation" ? "bg-accent" : "bg-hover",
                )}
              />
              <div className="min-w-0 flex-1">
                {linked ? (
                  <button
                    type="button"
                    data-activity-id={activity.id}
                    data-step-id={activity.stepId}
                    onClick={() => onJumpToStep(activity.stepId as string)}
                    className="text-left text-sm font-medium text-foreground hover:text-accent"
                  >
                    {activity.title}
                  </button>
                ) : (
                  <span
                    data-activity-id={activity.id}
                    className="cursor-default text-left text-sm font-medium text-foreground"
                  >
                    {activity.title}
                    <span className="ml-2 text-xs text-muted-foreground">
                      {t("活动未关联步骤", "Activity is not linked to a step")}
                    </span>
                    {agentTrail?.available && (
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
                <ActivityMetadata activity={activity} />
              </div>
            </li>
          );
        })}
      </ol>
      {attemptPicker}
      {attemptDetails && <AttemptHistory {...attemptDetails} />}
    </aside>
  );
}

function agentTrailReason(agentTrail: AgentTrailStatus | undefined, t: ReturnType<typeof useCopy>) {
  if (!agentTrail)
    return t("此尝试的 AgentTrail 状态未知。", "AgentTrail status for this attempt is unknown.");
  if (agentTrail.available) return undefined;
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
  return (
    (agentTrail.reasonCode && reasons[agentTrail.reasonCode]) ??
    agentTrail.reason ??
    t("AgentTrail 暂不可用", "AgentTrail is unavailable")
  );
}

function LinkedAgentTrail() {
  const t = useCopy();
  return (
    <p className="mt-2 text-xs text-foreground">
      {t("AgentTrail 已关联此尝试。", "AgentTrail is linked to this attempt.")}
    </p>
  );
}

function ActivityMetadata({ activity }: { activity: ActivityItem }) {
  const t = useCopy();
  const source = activity.kind === "agenttrail" ? "AgentTrail" : "T3";
  return (
    <p className="mt-0.5 text-xs text-muted-foreground">
      {source} · {activity.time}
      {activity.actor !== source && ` · ${activity.actor}`}
      {activity.attempt !== undefined &&
        ` · ${t("第 {attempt} 次尝试", "Attempt {attempt}", { attempt: activity.attempt })}`}
    </p>
  );
}

export function AttemptExecution({
  evidence,
  historical = false,
}: {
  evidence: AttemptEvidence | undefined;
  historical?: boolean;
}) {
  const t = useCopy();
  const unknown = t("未知", "Unknown");
  const waitReasons = {
    tool: t("工具", "Tool"),
    approval: t("批准", "Approval"),
    input: t("输入", "Input"),
    dependency: t("依赖项", "Dependency"),
    unknown,
  };
  return (
    <div className="mt-2 space-y-1 text-xs text-foreground">
      <p className="font-medium">{t("T3 执行记录", "T3 execution evidence")}</p>
      <dl className="space-y-1">
        <div className="flex justify-between gap-3">
          <dt>
            {historical ? t("已记录的操作", "Recorded action") : t("当前操作", "Current action")}
          </dt>
          <dd className="min-w-0 text-right wrap-anywhere">{evidence?.currentAction || unknown}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt>{t("等待原因", "Wait reason")}</dt>
          <dd>{waitReasons[evidence?.waitReason ?? "unknown"] ?? unknown}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt>{t("最近活动时间", "Last activity")}</dt>
          <dd className="min-w-0 text-right wrap-anywhere">
            {evidence?.lastActivityAt ? (
              <time dateTime={evidence.lastActivityAt}>{evidence.lastActivityAt}</time>
            ) : (
              unknown
            )}
          </dd>
        </div>
      </dl>
    </div>
  );
}

function AttemptHistory({
  attempt,
  history,
}: Pick<ReturnType<typeof stepAttemptEvidence>, "attempt" | "history">) {
  const t = useCopy();
  if (attempt === 1) return null;
  return (
    <section className="mx-5 mb-5 space-y-2 border-t border-border pt-3 text-sm">
      <h4 className="font-medium">{t("尝试历史", "Attempt history")}</h4>
      {history.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {t("历史尝试的证据不可用。", "Attempt history is unavailable.")}
        </p>
      ) : attempt !== undefined && history.length < attempt - 1 ? (
        <p className="text-xs text-muted-foreground">
          {t("部分历史尝试的证据不可用。", "Evidence is unavailable for some earlier attempts.")}
        </p>
      ) : null}
      {history.map((evidence) => (
        <details key={`${evidence.stepId}/${evidence.attempt}`}>
          <summary className="cursor-pointer">
            {t("第 {attempt} 次尝试", "Attempt {attempt}", { attempt: evidence.attempt })}
          </summary>
          <AttemptExecution evidence={evidence} historical />
          {evidence.agentTrail?.available ? (
            <LinkedAgentTrail />
          ) : (
            <p className="mt-2 text-xs text-muted-foreground">
              {agentTrailReason(evidence.agentTrail, t)}
            </p>
          )}
          <ol className="mt-2 list-none space-y-2">
            {evidence.activities.map((activity) => (
              <li key={activity.id}>
                <p className="wrap-anywhere">{activity.title}</p>
                <ActivityMetadata activity={activity} />
              </li>
            ))}
          </ol>
        </details>
      ))}
    </section>
  );
}
