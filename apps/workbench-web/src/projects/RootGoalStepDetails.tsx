import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import type {
  TaskDetailSnapshot,
  WorkbenchGoalStepActivity,
  WorkbenchGoalStepHistoryPage,
} from "@t3tools/contracts";
import type { ChatMessage } from "../workbench/task-detail/conversations";
import { ConversationMessages } from "../workbench/task-detail/ConversationMessages";
import { ActivityRail } from "../workbench/task-detail/ActivityRail";
import {
  stepAttemptEvidence,
  type AttemptEvidence,
} from "../workbench/task-detail/attemptEvidence";
import { rootGoalClient } from "./rootGoalClient";
import { RootGoalContent, rootStatus } from "./RootGoalContent";
import { isGoalHandoff, RootGoalEvidence } from "./RootGoalEvidence";
import { useCopy } from "../i18n/LanguageProvider";
import { useResource } from "./useResource";

export function RootGoalStepDetails({
  projectId,
  taskId,
  stepId,
  title,
  step,
  currentAttempt,
  snapshot,
  roundId,
  legacy = false,
  onClose,
  onSelectStep,
  readActivity,
}: {
  projectId: string;
  taskId: string;
  stepId: string;
  title: string;
  step: Record<string, unknown>;
  currentAttempt?: number | undefined;
  snapshot: TaskDetailSnapshot | undefined;
  roundId?: string | undefined;
  /** A reconstructed pre-snapshot round has no attributable run evidence; keep it read-only. */
  legacy?: boolean;
  onClose: () => void;
  onSelectStep: (stepId: string) => void;
  readActivity: ReadStepActivity;
}) {
  const t = useCopy();
  const attempt = typeof step.attempt === "number" ? step.attempt : 1;
  const expectedAttempt = currentAttempt ?? attempt;
  // A selected historical round reads the exact archived attempt by round identity, so a
  // step the new plan dropped is still served from its own record instead of the live step.
  const archivedRound = useMemo(
    () => (roundId !== undefined ? { roundId, attempt } : undefined),
    [roundId, attempt],
  );
  const historicalAttempt =
    archivedRound !== undefined
      ? archivedRound.attempt
      : expectedAttempt > attempt
        ? attempt
        : undefined;
  const role = String(step.executor || step.nodeId || t("团队岗位", "Team role"));
  const [history, setHistory] = useState<readonly ChatMessage[]>([]);
  const [attemptDetails, setAttemptDetails] =
    useState<WorkbenchGoalStepHistoryPage["attemptDetails"]>();
  const historyCache = useRef(new Map<string, ChatMessage>());
  const [historyError, setHistoryError] = useState<string>();
  const [historyRevision, setHistoryRevision] = useState(0);
  const [settledHistoryRevision, setSettledHistoryRevision] = useState(-1);
  const historyLoading = !legacy && settledHistoryRevision !== historyRevision;
  useEffect(() => {
    if (legacy) return;
    const controller = new AbortController();
    void rootGoalClient
      .stepHistory(
        projectId,
        taskId,
        stepId,
        expectedAttempt,
        controller.signal,
        (messages, page) => {
          if (controller.signal.aborted) return;
          if (page.attemptDetails) setAttemptDetails(page.attemptDetails);
          for (const message of messages) historyCache.current.set(message.id, message);
          setHistory([...historyCache.current.values()]);
        },
        historicalAttempt,
        archivedRound,
      )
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
  }, [
    projectId,
    taskId,
    stepId,
    expectedAttempt,
    historicalAttempt,
    historyRevision,
    legacy,
    archivedRound,
  ]);
  const handoff = historicalAttempt === undefined ? step.handoff : attemptDetails?.handoff;
  return (
    <StepDetails
      title={title}
      attempt={attempt}
      byline={typeof step.status === "string" ? `${role} · ${rootStatus(step.status, t)}` : role}
      input={historicalAttempt === undefined ? step.input : attemptDetails?.input}
      output={historicalAttempt === undefined ? step.output : attemptDetails?.output}
      failed={
        historicalAttempt === undefined
          ? step.status === "failed"
          : attemptDetails?.failureSummary !== undefined
      }
      message={historicalAttempt === undefined ? step.message : attemptDetails?.failureSummary}
      onClose={onClose}
      activity={
        legacy ? (
          <p role="status" className="product-muted p-6">
            {t(
              "此历史轮早于完整存档，运行活动不可用。",
              "This ended round predates the full archive; run activity is unavailable.",
            )}
          </p>
        ) : (
          <RootGoalStepActivity
            projectId={projectId}
            taskId={taskId}
            stepId={stepId}
            attempt={attempt}
            expectedAttempt={expectedAttempt}
            historicalAttempt={historicalAttempt}
            round={archivedRound}
            running={historicalAttempt === undefined && step.status === "running"}
            snapshot={snapshot}
            onClose={onClose}
            onSelectStep={onSelectStep}
            readActivity={readActivity}
          />
        )
      }
    >
      <div className="root-goal-section min-w-0 p-6">
        {attemptDetails?.sentInput !== undefined && (
          <details>
            <summary>{t("已发送的执行输入", "Sent execution input")}</summary>
            <pre className="whitespace-pre-wrap break-words">{attemptDetails.sentInput}</pre>
          </details>
        )}
        {isGoalHandoff(handoff) && (
          <RootGoalEvidence
            projectId={projectId}
            taskId={taskId}
            stepId={stepId}
            handoff={handoff}
            historicalAttempt={historicalAttempt}
            roundId={roundId}
            onSelectStep={onSelectStep}
          />
        )}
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
            <p>
              {legacy
                ? t(
                    "此历史轮早于完整存档，内部线程记录不可用。",
                    "This ended round predates the full archive; the internal thread record is unavailable.",
                  )
                : t("此尝试暂无内部线程记录。", "No internal thread history for this attempt.")}
            </p>
          )}
          <ConversationMessages messages={history} collapseExecutionInputs />
        </section>
      </div>
    </StepDetails>
  );
}

export function StepDetails({
  title,
  attempt,
  byline,
  input,
  inputNotice,
  output,
  failed,
  message,
  onClose,
  activity,
  children,
}: {
  title: string;
  attempt: number | undefined;
  byline: string;
  input: unknown;
  inputNotice?: ReactNode;
  output: unknown;
  failed: boolean;
  message: unknown;
  onClose: () => void;
  activity: ReactNode;
  children?: ReactNode;
}) {
  const t = useCopy();
  const [activityOpen, setActivityOpen] = useState(false);
  const attemptTitle =
    attempt === undefined
      ? title
      : t("{title} · 第 {attempt} 次尝试", "{title} · Attempt {attempt}", { title, attempt });
  return (
    <section className="border-t border-[var(--product-border)]" aria-label={attemptTitle}>
      <header className="product-title-row px-6 py-5">
        <div>
          <h3>{attemptTitle}</h3>
          <p className="product-muted">{byline}</p>
        </div>
        <button className="product-button" onClick={onClose}>
          {t("返回任务总览", "Back to task overview")}
        </button>
      </header>
      <div className="grid xl:grid-cols-[minmax(0,1fr)_300px] xl:grid-rows-[auto_1fr]">
        <section
          aria-label={t("步骤输入与产出", "Step inputs and outputs")}
          className="root-goal-section p-6"
        >
          <h3>{t("输入与产出", "Inputs and outputs")}</h3>
          {inputNotice}
          <RootGoalContent
            markdown
            value={{
              input,
              output: output ?? t("尚无产出", "No output yet"),
              [failed ? "failureSummary" : "message"]: message,
            }}
          />
        </section>
        <details
          className="xl:col-start-2 xl:row-span-2 xl:row-start-1"
          onToggle={(event) => setActivityOpen(event.currentTarget.open)}
        >
          <summary className="cursor-pointer px-6 py-4 text-sm font-medium">
            {t("步骤活动", "Step activity")}
          </summary>
          {activityOpen && activity}
        </details>
        {children}
      </div>
    </section>
  );
}

type ReadStepActivity = (
  projectId: string,
  taskId: string,
  stepId: string,
  attempt: number,
  signal: AbortSignal,
  historicalAttempt?: number,
  round?: { readonly roundId: string; readonly attempt: number },
) => Promise<WorkbenchGoalStepActivity>;

function RootGoalStepActivity({
  projectId,
  taskId,
  stepId,
  attempt,
  expectedAttempt,
  historicalAttempt,
  round,
  running,
  snapshot,
  onClose,
  onSelectStep,
  readActivity,
}: {
  projectId: string;
  taskId: string;
  stepId: string;
  attempt: number;
  expectedAttempt: number;
  historicalAttempt: number | undefined;
  round?: { readonly roundId: string; readonly attempt: number } | undefined;
  running: boolean;
  snapshot: TaskDetailSnapshot | undefined;
  onClose: () => void;
  onSelectStep: (stepId: string) => void;
  readActivity: ReadStepActivity;
}) {
  const t = useCopy();
  // A stored projection for this exact step attempt is authoritative; never fetch a live
  // fallback over it.
  const attemptDetails = stepAttemptEvidence(snapshot, stepId, attempt);
  const storedEvidence = attemptDetails.current;
  const [activity, setActivity] = useState<WorkbenchGoalStepActivity & AttemptEvidence>();
  const [activityError, setActivityError] = useState<string>();
  const [activityRevision, setActivityRevision] = useState(0);
  const [settledActivityRevision, setSettledActivityRevision] = useState(-1);
  const activityLoading =
    storedEvidence === undefined && settledActivityRevision !== activityRevision;
  useEffect(() => {
    if (storedEvidence) return;
    const controller = new AbortController();
    const read = Effect.promise(async () => {
      if (running && document.visibilityState !== "visible") return;
      try {
        const value = await readActivity(
          projectId,
          taskId,
          stepId,
          expectedAttempt,
          controller.signal,
          historicalAttempt,
          round,
        );
        if (controller.signal.aborted) return;
        setActivity(value);
        setActivityError(undefined);
      } catch (cause) {
        if (controller.signal.aborted) return;
        setActivityError(cause instanceof Error ? cause.message : "步骤活动读取失败。");
      } finally {
        if (!controller.signal.aborted) setSettledActivityRevision(activityRevision);
      }
    });
    void Effect.runPromise(running ? Effect.repeat(read, Schedule.spaced("4 seconds")) : read, {
      signal: controller.signal,
    }).catch(() => undefined);
    return () => controller.abort();
  }, [
    projectId,
    taskId,
    stepId,
    expectedAttempt,
    historicalAttempt,
    activityRevision,
    running,
    readActivity,
    storedEvidence,
    round,
  ]);
  const [earlierAttempt, setEarlierAttempt] = useState<number>();
  const loadEarlier = useCallback(
    (signal: AbortSignal) =>
      earlierAttempt === undefined || round !== undefined
        ? Promise.resolve(undefined)
        : readActivity(projectId, taskId, stepId, expectedAttempt, signal, earlierAttempt),
    [projectId, taskId, stepId, expectedAttempt, earlierAttempt, readActivity, round],
  );
  const { resource: earlier, retry: retryEarlier } = useResource(loadEarlier);
  const currentEvidence = activity ?? storedEvidence;
  const selectedEarlier =
    round === undefined && earlier.status === "ready" ? earlier.value : undefined;
  const earlierEvidence = selectedEarlier
    ? [
        selectedEarlier,
        ...attemptDetails.history.filter((item) => item.attempt !== selectedEarlier.attempt),
      ]
    : attemptDetails.history;
  const retryResult = activityError
    ? t("请求失败，详见上方错误信息。", "Request failed. See the error above.")
    : activity?.agentTrail.reasonCode === "not_connected"
      ? t(
          "请在本步骤的工作目录启动 AgentTrail 采集，再重试。",
          "Start AgentTrail in the step’s workspace, then retry.",
        )
      : t("本次读取到 {count} 条 AgentTrail 活动。", "Found {count} AgentTrail activities.", {
          count: activity?.activities.filter((entry) => entry.kind === "agenttrail").length ?? 0,
        });
  return (
    <ActivityRail
      activities={currentEvidence?.activities ?? []}
      agentTrail={
        activityError
          ? { available: false, reason: activityError }
          : storedEvidence
            ? currentEvidence?.agentTrail?.available
              ? currentEvidence.agentTrail
              : { available: false }
            : (currentEvidence?.agentTrail ??
              (activityLoading
                ? { available: false, reason: t("正在读取 AgentTrail…", "Loading…") }
                : undefined))
      }
      attemptDetails={{ ...attemptDetails, current: currentEvidence, history: earlierEvidence }}
      attemptPicker={
        round === undefined &&
        attempt > 1 && (
          <form
            className="mx-5 mb-3 flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              const value = Number(new FormData(event.currentTarget).get("historicalAttempt"));
              if (!Number.isSafeInteger(value) || value < 1 || value >= attempt) return;
              if (value === earlierAttempt) retryEarlier();
              else setEarlierAttempt(value);
            }}
          >
            <label className="flex flex-col text-xs">
              {t("历史尝试", "Earlier attempt")}
              <input
                className="product-input w-24"
                type="number"
                name="historicalAttempt"
                min={1}
                max={attempt - 1}
                defaultValue={attempt - 1}
                required
              />
            </label>
            <button
              className="product-button"
              type="submit"
              disabled={earlierAttempt !== undefined && earlier.status === "loading"}
            >
              {t("查看历史活动", "View earlier activity")}
            </button>
            {earlier.status === "failed" && (
              <p className="w-full" role="alert">
                {earlier.message}
              </p>
            )}
          </form>
        )
      }
      stepIds={new Set([stepId])}
      focusedStepId={null}
      onJumpToStep={onSelectStep}
      onClearStepFocus={onClose}
      onRetryAgentTrail={() => setActivityRevision((value) => value + 1)}
      retrying={activityLoading}
      retryFeedback={
        activityRevision > 0 && !activityLoading
          ? t("第 {attempt} 次重试完成。{result}", "Retry {attempt} finished. {result}", {
              attempt: activityRevision,
              result: retryResult,
            })
          : undefined
      }
    />
  );
}
