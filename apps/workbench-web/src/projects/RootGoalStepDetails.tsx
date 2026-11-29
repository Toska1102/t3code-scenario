import { useEffect, useRef, useState } from "react";
import type { WorkbenchGoalStepActivity } from "@t3tools/contracts";
import type { ChatMessage } from "../workbench/task-detail/conversations";
import { ConversationMessages } from "../workbench/task-detail/ConversationMessages";
import { ActivityRail } from "../workbench/task-detail/ActivityRail";
import { rootGoalClient } from "./rootGoalClient";
import { RootGoalContent, rootStatus } from "./RootGoalContent";
import { useCopy } from "../i18n/LanguageProvider";

export function RootGoalStepDetails({
  projectId,
  taskId,
  stepId,
  title,
  step,
  onClose,
  onSelectStep,
}: {
  projectId: string;
  taskId: string;
  stepId: string;
  title: string;
  step: Record<string, unknown>;
  onClose: () => void;
  onSelectStep: (stepId: string) => void;
}) {
  const t = useCopy();
  const attempt = typeof step.attempt === "number" ? step.attempt : 1;
  const attemptTitle = t("{title} · 第 {attempt} 次尝试", "{title} · Attempt {attempt}", {
    title,
    attempt,
  });
  const [history, setHistory] = useState<readonly ChatMessage[]>([]);
  const historyCache = useRef(new Map<string, ChatMessage>());
  const [historyError, setHistoryError] = useState<string>();
  const [historyRevision, setHistoryRevision] = useState(0);
  const [settledHistoryRevision, setSettledHistoryRevision] = useState(-1);
  const historyLoading = settledHistoryRevision !== historyRevision;
  const [activity, setActivity] = useState<WorkbenchGoalStepActivity>();
  const [activityError, setActivityError] = useState<string>();
  const [activityRevision, setActivityRevision] = useState(0);
  const [settledActivityRevision, setSettledActivityRevision] = useState(-1);
  const activityLoading = settledActivityRevision !== activityRevision;
  useEffect(() => {
    const controller = new AbortController();
    void rootGoalClient
      .stepHistory(projectId, taskId, stepId, attempt, controller.signal, (messages) => {
        for (const message of messages) historyCache.current.set(message.id, message);
        setHistory([...historyCache.current.values()]);
      })
      .then(
        (messages) => {
          if (!controller.signal.aborted) {
            historyCache.current = new Map(messages.map((message) => [message.id, message]));
            setHistory(messages);
            setHistoryError(undefined);
            setSettledHistoryRevision(historyRevision);
          }
        },
        (cause: unknown) => {
          if (!controller.signal.aborted) {
            setHistoryError(cause instanceof Error ? cause.message : "内部线程记录读取失败。");
            setSettledHistoryRevision(historyRevision);
          }
        },
      );
    return () => controller.abort();
  }, [projectId, taskId, stepId, attempt, historyRevision]);
  useEffect(() => {
    const controller = new AbortController();
    void rootGoalClient.stepActivity(projectId, taskId, stepId, attempt, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) {
          setActivity(value);
          setActivityError(undefined);
          setSettledActivityRevision(activityRevision);
        }
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) {
          setActivityError(cause instanceof Error ? cause.message : "AgentTrail 活动读取失败。");
          setSettledActivityRevision(activityRevision);
        }
      },
    );
    return () => controller.abort();
  }, [projectId, taskId, stepId, attempt, activityRevision]);
  return (
    <section
      className="border-t border-[var(--product-border)]"
      aria-label={attemptTitle}
    >
      <header className="product-title-row px-6 py-5">
        <div>
          <h3>{attemptTitle}</h3>
          <p className="product-muted">
            {String(step.nodeId ?? step.executor ?? t("团队岗位", "Team role"))} ·{" "}
            {rootStatus(String(step.status ?? "pending"), t)}
          </p>
        </div>
        <button className="product-button" onClick={onClose}>
          {t("返回任务总览", "Back to task overview")}
        </button>
      </header>
      <div className="flex flex-col items-stretch xl:flex-row">
        <div className="root-goal-section flex-1 p-6">
          <section
            aria-label={t("步骤输入与产出", "Step inputs and outputs")}
            className="root-goal-section"
          >
            <h3>{t("输入与产出", "Inputs and outputs")}</h3>
            <RootGoalContent
              value={{
                input: step.input,
                output: step.output ?? t("尚无产出", "No output yet"),
                message: step.message,
              }}
            />
          </section>
          <section
            aria-label={t("内部线程记录", "Internal thread history")}
            className="root-goal-section"
          >
            <div className="product-title-row">
              <h3>{t("内部线程记录", "Internal thread history")}</h3>
              <button
                className="product-button"
                disabled={historyLoading}
                onClick={() => setHistoryRevision((value) => value + 1)}
              >
                {historyError
                  ? t("重试内部线程记录", "Retry loading")
                  : t("刷新内部线程记录", "Reload conversation")}
              </button>
            </div>
            <p className="product-muted">
              {t(
                "只读记录。如需补充信息，请返回根节点会话。",
                "Read-only record. Return to the root conversation to add information.",
              )}
            </p>
            {historyLoading && <p role="status">{t("正在读取内部线程记录…", "Loading…")}</p>}
            {historyError && (
              <p role="alert" className="product-error">
                {historyError}
              </p>
            )}
            {!historyLoading && !historyError && history.length === 0 && (
              <p>{t("此尝试暂无内部线程记录。", "No internal thread history for this attempt.")}</p>
            )}
            <ConversationMessages messages={history} />
          </section>
        </div>
        <ActivityRail
          feedTitle={t("AgentTrail · 步骤活动", "AgentTrail · Step activity")}
          activities={activity?.activities ?? []}
          agentTrail={
            activityError
              ? { available: false, reason: activityError }
              : (activity?.agentTrail ?? {
                  available: false,
                  reason: t("正在读取 AgentTrail…", "Loading…"),
                })
          }
          stepIds={new Set([stepId])}
          focusedStepId={null}
          onJumpToStep={onSelectStep}
          onClearStepFocus={onClose}
          onRetryAgentTrail={() => setActivityRevision((value) => value + 1)}
          retrying={activityLoading}
        />
      </div>
    </section>
  );
}
