import { useEffect, useRef, useState } from "react";
import type { WorkbenchGoalStepActivity } from "../../../../packages/contracts/src/workbenchGoals";
import type { ChatMessage } from "../workbench/task-detail/conversations";
import { ConversationMessages } from "../workbench/task-detail/ConversationMessages";
import { ActivityRail } from "../workbench/task-detail/ActivityRail";
import { rootGoalClient } from "./rootGoalClient";
import { RootGoalContent, rootStatus } from "./RootGoalContent";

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
  const attempt = typeof step.attempt === "number" ? step.attempt : 1;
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
  const activityLoading = settledActivity !== activityRevision;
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
      aria-label={`${title} · 第 ${attempt} 次尝试`}
    >
      <header className="product-title-row px-6 py-5">
        <div>
          <h3>
            {title} · 第 {attempt} 次尝试
          </h3>
          <p className="product-muted">
            {String(step.nodeId ?? step.executor ?? "团队岗位")} ·{" "}
            {rootStatus(String(step.status ?? "pending"))}
          </p>
        </div>
        <button className="product-button" onClick={onClose}>
          返回任务总览
        </button>
      </header>
      <div className="flex flex-col items-stretch xl:flex-row">
        <div className="root-goal-section flex-1 p-6">
          <section aria-label="步骤输入与产出" className="root-goal-section">
            <h3>输入与产出</h3>
            <RootGoalContent
              value={{
                input: step.input,
                output: step.output ?? "尚无产出",
                message: step.message,
              }}
            />
          </section>
          <section aria-label="内部线程记录" className="root-goal-section">
            <div className="product-title-row">
              <h3>内部线程记录</h3>
              <button
                className="product-button"
                disabled={historyLoading}
                onClick={() => setHistoryRevision((value) => value + 1)}
              >
                {historyError ? "重试内部线程记录" : "刷新内部线程记录"}
              </button>
            </div>
            <p className="product-muted">只读记录。如需补充信息，请返回根节点会话。</p>
            {historyLoading && <p role="status">正在读取内部线程记录…</p>}
            {historyError && (
              <p role="alert" className="product-error">
                {historyError}
              </p>
            )}
            {!historyLoading && !historyError && history.length === 0 && (
              <p>此尝试暂无内部线程记录。</p>
            )}
            <ConversationMessages messages={history} />
          </section>
        </div>
        <ActivityRail
          feedTitle="AgentTrail · 步骤活动"
          activities={activity?.activities ?? []}
          agentTrail={
            activityError
              ? { available: false, reason: activityError }
              : (activity?.agentTrail ?? { available: false, reason: "正在读取 AgentTrail…" })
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
