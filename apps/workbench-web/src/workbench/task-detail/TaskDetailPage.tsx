import { taskDisplayTitle, taskHint } from "../../tasks/taskIdentity";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { TaskDetailHistoryCursor } from "@t3tools/contracts";
import { useCopy } from "../../i18n/LanguageProvider";

import type { ConversationScope, StepNode, TaskDetailSnapshot } from "./domain";
import { conversationScopeKey, isRootConversation } from "./domain";
import { createConversationStore } from "./conversations";
import { initialTaskRuntime, reduceTaskRuntime, type TaskRuntimeState } from "./runtime";
import type { TeamInfo, TaskDetailPorts, TaskSummary } from "./ports";
import { ActivityRail, AttemptExecution } from "./ActivityRail";
import { stepAttemptEvidence } from "./attemptEvidence";
import { ConversationPanel } from "./ConversationPanel";
import { StepGraph } from "./StepGraph";
import { cn } from "./cn";
import { TaskRailProvider } from "./taskRail";
import "./taskDetail.css";

export interface TaskDetailPageProps {
  readonly projectName: string;
  readonly team: TeamInfo;
  readonly tasks: readonly TaskSummary[];
  readonly selectedTaskId: string;
  readonly onSelectTask: (taskId: string) => void;
  readonly ports?: TaskDetailPorts;
  readonly goalSnapshot?: TaskDetailSnapshot | undefined;
  readonly goalHeader?: ReactNode;
  readonly draftSlot?: ReactNode;
  readonly stepDestination?: { readonly stepId: string; readonly attempt: number } | undefined;
  readonly renderGoalStepDetails?: (
    step: StepNode,
    close: () => void,
    select: (id: string) => void,
  ) => ReactNode;
  readonly renderManualStepDetails?: (input: {
    step: StepNode;
    snapshot: TaskDetailSnapshot;
    close: () => void;
    select: (id: string) => void;
    retryActivity: () => void;
  }) => ReactNode;
  readonly agentAvailability?: string;
  readonly onBackToProject: () => void;
  readonly onOpenAgentConnections?: () => void;
  /** Review area owned by the review flow; rendered between the graph and conversations. */
  readonly reviewSlot?: ReactNode;
  /** Results area owned by the delivery flow; rendered next to the review slot. */
  readonly resultsSlot?: ReactNode;
  readonly reviewHref?: string;
  readonly actionableReviewCount?: number;
  readonly resultsHref?: string;
  readonly rootConversation?: ReactNode;
  readonly projectChat?: ReactNode;
  readonly runSelector?: ReactNode;
  readonly runNotice?: ReactNode;
  readonly taskListNotice?: ReactNode;
  readonly readOnly?: boolean;
  readonly showNavigation?: boolean;
  readonly refreshToken?: number;
  readonly onSnapshot?: (snapshot: import("./domain").TaskDetailSnapshot) => void;
}

const TASK_BADGE_STYLE: Record<TaskSummary["status"], string> = {
  done: "text-success",
  "awaiting-review": "text-warning",
  "pending-delivery": "text-warning",
  paused: "text-warning",
  draft: "text-muted-foreground",
  "awaiting-start": "text-warning",
  scheduled: "text-accent",
  planning: "text-accent",
  "awaiting-input": "text-warning",
  cancelled: "text-muted-foreground",
  running: "text-accent",
  failed: "text-destructive",
};

export function TaskDetailPage({
  projectName,
  team,
  tasks,
  selectedTaskId,
  onSelectTask,
  ports,
  goalSnapshot,
  goalHeader,
  draftSlot,
  stepDestination,
  renderGoalStepDetails,
  renderManualStepDetails,
  agentAvailability,
  onBackToProject,
  onOpenAgentConnections,
  reviewSlot,
  resultsSlot,
  reviewHref,
  actionableReviewCount = 0,
  resultsHref,
  rootConversation,
  projectChat,
  runSelector,
  runNotice,
  taskListNotice,
  readOnly = false,
  showNavigation = true,
  refreshToken = 0,
  onSnapshot,
}: TaskDetailPageProps) {
  const t = useCopy();
  const compact = () => window.matchMedia?.("(max-width: 1023px)").matches ?? false;
  const [navigationCollapsed, setNavigationCollapsed] = useState(compact);
  const [conversationCollapsed, setConversationCollapsed] = useState(compact);
  const leftHeading = useRef<HTMLHeadingElement | null>(null);
  const leftReopen = useRef<HTMLButtonElement | null>(null);
  const rightAside = useRef<HTMLElement | null>(null);
  const rightReopen = useRef<HTMLButtonElement | null>(null);
  const focusRail = useRef<"left" | "right" | null>(null);
  // Hiding a rail hides the control that had focus, so carry focus to that rail's
  // replacement: the reopen strip when hidden, otherwise the section itself. Only
  // the rail the user toggled moves focus, even when the other one closes too.
  useEffect(() => {
    const rail = focusRail.current;
    if (!rail) return;
    focusRail.current = null;
    (rail === "left"
      ? navigationCollapsed
        ? leftReopen.current
        : leftHeading.current
      : conversationCollapsed
        ? rightReopen.current
        : rightAside.current
    )?.focus();
  }, [navigationCollapsed, conversationCollapsed]);
  const navigationId = useId();
  const conversationId = useId();
  const navigationBodyId = `${navigationId}-body`;
  const conversationBodyId = `${conversationId}-body`;
  const statusLabels = {
    running: t("执行中", "Running"),
    paused: t("已暂停", "Paused"),
    draft: t("草稿", "Draft"),
    "awaiting-start": t("待确认启动", "Awaiting start confirmation"),
    scheduled: t("已确认，等待调度", "Confirmed, waiting to be scheduled"),
    planning: t("正在规划", "Planning"),
    "awaiting-input": t("待补充信息", "Awaiting input"),
    cancelled: t("已取消", "Cancelled"),
    "awaiting-review": t("待评审", "Awaiting review"),
    "pending-delivery": t("待保存正式结果", "Waiting to save formal results"),
    done: t("已完成", "Completed"),
    failed: t("失败", "Failed"),
  };
  const [runtimes, setRuntimes] = useState<ReadonlyMap<string, TaskRuntimeState>>(
    () => new Map([[selectedTaskId, initialTaskRuntime(selectedTaskId)]]),
  );
  const runtime = runtimes.get(selectedTaskId) ?? initialTaskRuntime(selectedTaskId);
  const snapshot = goalSnapshot ?? runtime.snapshot;
  const versionNumber =
    snapshot?.planOrigin === "workflow"
      ? /\/v(\d+)$/.exec(snapshot.workflowVersion)?.[1]
      : undefined;

  // The store is a mutable cache outside React; storeVersion bumps force re-render.
  const store = useMemo(() => createConversationStore(), []);
  const [, setStoreVersion] = useState(0);
  const bumpStore = useCallback(() => setStoreVersion((v) => v + 1), []);

  // Selected step is kept per task, so switching tasks preserves each task's focus.
  const [stepFocusByTask, setStepFocusByTask] = useState<ReadonlyMap<string, string | null>>(
    () => new Map(),
  );
  const destinationKey = stepDestination
    ? JSON.stringify([selectedTaskId, stepDestination.stepId, stepDestination.attempt])
    : undefined;
  const [dismissedDestination, setDismissedDestination] = useState<string>();
  const linkedStep = destinationKey !== dismissedDestination ? stepDestination : undefined;
  const selectedStepId = linkedStep?.stepId ?? stepFocusByTask.get(selectedTaskId) ?? null;
  const step = snapshot?.graph.steps.find((step) => step.id === selectedStepId);
  const selectedStep = step && linkedStep ? { ...step, attempt: linkedStep.attempt } : step;
  const [scopeByTask, setScopeByTask] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [historyFailure, setHistoryError] = useState<"load" | "paging" | { message: string }>();
  const historyError =
    historyFailure === "load"
      ? t("无法读取会话记录。", "Could not read the conversation history.")
      : historyFailure === "paging"
        ? t("会话分页未前进，请重新读取。", "Conversation paging did not advance. Reload it.")
        : historyFailure?.message;
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const [historyPages, setHistoryPages] = useState<{
    scopeKey: string;
    cursors: readonly (TaskDetailHistoryCursor | undefined)[];
  }>();
  const [snapshotAttempt, setSnapshotAttempt] = useState(0);
  const snapshotRequest = useMemo(
    () => ({ taskId: selectedTaskId, refreshToken, attempt: snapshotAttempt }),
    [selectedTaskId, refreshToken, snapshotAttempt],
  );
  const sendSeq = useRef(0);

  const updateRuntime = useCallback(
    (taskId: string, action: Parameters<typeof reduceTaskRuntime>[1]) => {
      setRuntimes((prev) => {
        const state = prev.get(taskId) ?? initialTaskRuntime(taskId);
        return new Map(prev).set(taskId, reduceTaskRuntime(state, action));
      });
    },
    [setRuntimes],
  );

  useEffect(() => {
    if (!ports) return;
    const { snapshot: snapshotPort, events } = ports;
    const selectedTaskId = snapshotRequest.taskId;
    let active = true;
    let loading = false;
    let queued = false;
    async function fetchSnapshot() {
      queued = true;
      if (loading) return;
      loading = true;
      while (queued) {
        if (!active) return;
        queued = false;
        updateRuntime(selectedTaskId, { type: "snapshot-loading" });
        try {
          const next = await snapshotPort.fetchSnapshot(selectedTaskId);
          if (!active) return;
          updateRuntime(selectedTaskId, { type: "snapshot-loaded", snapshot: next });
          onSnapshot?.(next);
        } catch (error) {
          if (!active) return;
          updateRuntime(selectedTaskId, {
            type: "transport-failed",
            message: error instanceof Error ? error.message : "",
          });
        }
      }
      loading = false;
    }
    const subscription = events.subscribe(selectedTaskId, {
      onEvent: (event) => {
        if (event.type === "conversation-message") {
          store.append(event.scope, event.message);
          bumpStore();
          return;
        }
        updateRuntime(selectedTaskId, event);
      },
      onGap: () => {
        updateRuntime(selectedTaskId, { type: "stream-gap" });
        void fetchSnapshot();
      },
      onTransportError: (message) => {
        updateRuntime(selectedTaskId, { type: "transport-failed", message });
      },
    });
    void fetchSnapshot();
    return () => {
      active = false;
      subscription.close();
    };
  }, [snapshotRequest, ports, store, bumpStore, updateRuntime, onSnapshot]);

  const activeScopeKey = snapshot
    ? (scopeByTask.get(selectedTaskId) ??
      (snapshot.conversations[0] ? conversationScopeKey(snapshot.conversations[0].scope) : ""))
    : "";
  const activeScope =
    snapshot && activeScopeKey
      ? (snapshot.conversations.find(
          (entry) => conversationScopeKey(entry.scope) === activeScopeKey,
        )?.scope ??
        snapshot.conversations[0]?.scope ??
        null)
      : null;
  const showRoot = Boolean(rootConversation && activeScope && isRootConversation(activeScope));
  const historyRequest = useMemo(
    () => ({
      scope: showRoot ? null : activeScope,
      attempt: historyAttempt,
      cursor: historyPages?.scopeKey === activeScopeKey ? historyPages.cursors.at(-1) : undefined,
    }),
    [activeScope, historyAttempt, historyPages, activeScopeKey, showRoot],
  );
  const [historyPage, setHistoryPage] = useState<{
    request: typeof historyRequest;
    nextCursor: TaskDetailHistoryCursor | null;
  }>();

  useEffect(() => {
    const activeScope = historyRequest.scope;
    if (!activeScope || !ports) return;
    let active = true;
    const controller = new AbortController();
    const page = ports.conversations.readHistoryPage
      ? ports.conversations.readHistoryPage(activeScope, historyRequest.cursor, controller.signal)
      : ports.conversations
          .listMessages(activeScope, controller.signal)
          .then((messages) => ({ messages, nextCursor: null }));
    void page.then(
      ({ messages, nextCursor }) => {
        if (!active) return;
        setHistoryError(undefined);
        setHistoryPage({ request: historyRequest, nextCursor });
        store.replaceMessages(activeScope, messages);
        bumpStore();
      },
      (cause: unknown) => {
        if (active) setHistoryError(cause instanceof Error ? { message: cause.message } : "load");
      },
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [historyRequest, ports, store, bumpStore]);

  const handleSend = useCallback(
    (scope: ConversationScope, text: string) => {
      if (!ports || readOnly || !store.canSend(scope, text)) return;
      sendSeq.current += 1;
      const messageId = `local-${sendSeq.current}`;
      store.setSending(scope, true);
      store.append(scope, { id: messageId, role: "user", text, status: "pending" });
      // The text now lives in the pending message; the composer starts fresh.
      store.setDraft(scope, "");
      bumpStore();
      void ports.conversations
        .sendMessage(scope, text)
        .then(() => {
          store.markSent(scope, messageId);
        })
        .catch(() => {
          store.markFailed(scope, messageId);
        })
        .finally(() => {
          store.setSending(scope, false);
          bumpStore();
        });
    },
    [ports, store, bumpStore, readOnly],
  );

  const handleRetrySend = useCallback(
    (scope: ConversationScope, messageId: string, text: string) => {
      if (!ports || readOnly || !store.canSend(scope, text)) return;
      store.setSending(scope, true);
      store.setStatus(scope, messageId, "pending");
      bumpStore();
      void ports.conversations
        .sendMessage(scope, text)
        .then(() => {
          store.markSent(scope, messageId);
        })
        .catch(() => {
          store.markFailed(scope, messageId);
        })
        .finally(() => {
          store.setSending(scope, false);
          bumpStore();
        });
    },
    [ports, store, bumpStore, readOnly],
  );

  const focusStep = useCallback(
    (taskId: string, stepId: string | null) => {
      setDismissedDestination(destinationKey);
      setStepFocusByTask((prev) => new Map(prev).set(taskId, stepId));
    },
    [destinationKey],
  );

  const selectTask = useCallback(
    (taskId: string) => {
      onSelectTask(taskId);
    },
    [onSelectTask],
  );

  const stepIds = new Set(snapshot?.graph.steps.map((step) => step.id) ?? []);
  const selectedDetails = useRef<HTMLElement>(null);
  const linkedAttempt = linkedStep?.attempt;
  const focusedStepId = selectedStep?.id;
  useLayoutEffect(() => {
    if (!focusedStepId) return;
    if (linkedAttempt !== undefined) selectedDetails.current?.focus();
    else selectedDetails.current?.scrollIntoView?.({ block: "nearest" });
  }, [linkedAttempt, focusedStepId]);
  const manualStepSelected = Boolean(selectedStep && renderManualStepDetails);
  const selectedAttempt =
    snapshot &&
    selectedStep &&
    !manualStepSelected &&
    (!renderGoalStepDetails || selectedStep.kind === "humanReview")
      ? stepAttemptEvidence(snapshot, selectedStep.id, selectedStep.attempt)
      : undefined;

  return (
    <div
      className="workbench-task-detail flex h-full min-h-0 flex-col bg-background text-foreground"
      role="region"
      aria-label={
        readOnly
          ? t("任务详情（内部会话只读）", "Task details (internal conversation is read-only)")
          : t("任务详情", "Task details")
      }
    >
      {showNavigation && (
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-surface px-4 py-4 sm:px-6">
          <div className="flex items-center gap-2 text-sm">
            <span className="flex h-8 w-8 items-center justify-center rounded-full border border-accent/40 font-semibold text-accent">
              A
            </span>
            <span className="font-semibold">{projectName}</span>
            <span className="text-muted-foreground">/</span>
            <span className="text-muted-foreground">{t("具体任务", "Task")}</span>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onBackToProject}
              className="rounded-lg border border-border bg-background px-4 py-2.5 text-sm hover:bg-hover"
            >
              {t("返回项目详情", "Back to project details")}
            </button>
            <button
              type="button"
              onClick={onOpenAgentConnections}
              className="rounded-lg border border-border bg-background px-4 py-2.5 text-sm hover:bg-hover"
            >
              {t("Agent 连接", "Agent connections")}
              {agentAvailability ? (
                <span className="ml-2 text-muted-foreground">{agentAvailability}</span>
              ) : null}
            </button>
          </div>
        </header>
      )}
      <div
        className={cn(
          "relative flex min-h-0 flex-1",
          renderGoalStepDetails && "task-detail-side-layout",
        )}
      >
        <aside
          id={navigationId}
          className={cn(
            "task-sidebar hidden shrink-0 flex-col border-r border-border bg-surface lg:flex",
            navigationCollapsed ? "task-rail-collapsed" : "w-[361px]",
          )}
        >
          {navigationCollapsed && (
            <button
              ref={leftReopen}
              type="button"
              className="task-rail-toggle task-rail-reopen"
              aria-expanded={false}
              aria-controls={navigationBodyId}
              aria-label={t("展开左栏", "Expand left sidebar")}
              onClick={() => {
                focusRail.current = "left";
                setNavigationCollapsed(false);
              }}
            >
              <span aria-hidden="true">▸</span>
            </button>
          )}
          {/* Hidden rather than unmounted: an open step, scroll offset and draft survive. */}
          <div id={navigationBodyId} className="task-sidebar-body" hidden={navigationCollapsed}>
            <section className="border-b border-border p-5">
              <div className="task-rail-heading">
                <h2 ref={leftHeading} tabIndex={-1} className="text-sm font-semibold">
                  {t("团队管理", "Team management")}
                </h2>
                <button
                  type="button"
                  className="task-rail-toggle"
                  aria-expanded={!navigationCollapsed}
                  aria-controls={navigationBodyId}
                  onClick={() => {
                    focusRail.current = "left";
                    setNavigationCollapsed(true);
                    if (compact()) setConversationCollapsed(true);
                  }}
                >
                  <span aria-hidden="true">◂</span>
                  <span className="task-rail-toggle-label">
                    {t("收起左栏", "Collapse left sidebar")}
                  </span>
                </button>
              </div>
              <dl className="mt-4 space-y-2 text-sm">
                <div className="flex gap-6">
                  <dt className="text-muted-foreground">{t("团队名称", "Team name")}</dt>
                  <dd>{team.name}</dd>
                </div>
                <div className="flex gap-6">
                  <dt className="shrink-0 text-muted-foreground">
                    {t("团队描述", "Team description")}
                  </dt>
                  <dd className="min-w-0">{team.description}</dd>
                </div>
                {team.establishedAt && (
                  <div className="flex gap-6">
                    <dt className="text-muted-foreground">{t("建立时间", "Established")}</dt>
                    <dd>{team.establishedAt}</dd>
                  </div>
                )}
              </dl>
              {team.nodeCount !== undefined && (
                <p className="mt-2 text-sm text-muted-foreground">
                  {t("{count} 个节点", "{count} nodes", { count: team.nodeCount })}
                </p>
              )}
            </section>
            <section className="flex min-h-0 flex-1 flex-col p-5">
              <h2 className="text-sm font-semibold">{t("项目任务", "Project tasks")}</h2>
              {taskListNotice}
              <ul className="m-0 mt-3 list-none space-y-2 overflow-auto p-0">
                {tasks.map((summary) => {
                  const task = runtimes.get(summary.taskId)?.snapshot ?? summary;
                  const selected = task.taskId === selectedTaskId;
                  const status = selected ? (snapshot?.status ?? task.status) : task.status;
                  return (
                    <li key={task.taskId}>
                      <button
                        type="button"
                        {...taskHint(task.taskId)}
                        data-task-id={task.taskId}
                        aria-current={selected ? "true" : undefined}
                        onClick={() => selectTask(task.taskId)}
                        className={cn(
                          "flex w-full items-center justify-between gap-3 rounded-xl border px-4 py-3 text-left",
                          selected
                            ? "border-accent/70 bg-[var(--product-accent-surface)]"
                            : "border-border bg-inset hover:bg-hover",
                        )}
                      >
                        <span className="min-w-0">
                          <span className="block text-sm font-medium">
                            {taskDisplayTitle(task.title, task.taskId, t("任务", "Task"))}
                          </span>
                        </span>
                        <span className={cn("task-status-badge", TASK_BADGE_STYLE[status])}>
                          {statusLabels[status]}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          </div>
        </aside>
        <main className="task-main min-h-0 min-w-0 flex-1 overflow-y-auto">
          {!renderGoalStepDetails && (
            <>
              <label
                {...taskHint(selectedTaskId)}
                className="task-mobile-picker flex items-center gap-2 py-2 text-sm lg:hidden"
              >
                <span className="shrink-0">{t("项目任务", "Project tasks")}</span>
                <select
                  aria-label={t("项目任务", "Project tasks")}
                  value={selectedTaskId}
                  onChange={(event) => selectTask(event.target.value)}
                >
                  {tasks.map((task) => (
                    <option key={task.taskId} value={task.taskId}>
                      {taskDisplayTitle(task.title, task.taskId, t("任务", "Task"))}
                    </option>
                  ))}
                </select>
              </label>
              {taskListNotice && <div className="lg:hidden">{taskListNotice}</div>}
            </>
          )}
          {resultsSlot && <div className="task-results-sticky">{resultsSlot}</div>}
          <div className="task-toolbar flex flex-wrap items-center justify-between gap-3 border-b border-border py-4">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="border-b-2 border-accent pb-4 text-sm font-medium text-accent">
                {t("运行进度", "Run progress")}
              </h2>
              {runSelector}
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {snapshot ? (
                <span className="rounded-full border border-border px-3 py-1.5 text-xs text-muted-foreground">
                  {snapshot.planOrigin === "goal"
                    ? t("根节点生成的计划", "Plan generated by the root agent")
                    : t("手动派发", "Manual dispatch")}
                  {versionNumber && ` · v${versionNumber}`}
                </span>
              ) : null}
              {!showNavigation && (
                <button type="button" onClick={onBackToProject}>
                  {t("返回项目", "Back to project")}
                </button>
              )}
              {goalHeader}
            </div>
          </div>
          {runNotice}
          {runtime.phase === "failed" ? (
            <div className="mt-6 rounded-lg border border-destructive bg-[var(--product-error-surface)] p-4 text-sm">
              <p>
                {t("暂时无法加载任务：{reason}", "Could not load the task: {reason}", {
                  reason: runtime.transportError || t("加载失败", "Load failed"),
                })}
              </p>
              <button
                type="button"
                onClick={() => setSnapshotAttempt((attempt) => attempt + 1)}
                className="mt-2 rounded-md border border-border px-3 py-1 text-xs hover:bg-hover"
              >
                {t("重试", "Retry")}
              </button>
            </div>
          ) : null}
          {draftSlot}
          {snapshot ? (
            <div className="task-run-view flex flex-col">
              <div className="task-title flex items-center justify-between py-4">
                <h1 tabIndex={0} {...taskHint(snapshot.taskId)} className="text-lg font-semibold">
                  {taskDisplayTitle(snapshot.title, snapshot.taskId, t("任务", "Task"))}
                </h1>
                {(resultsHref || (reviewHref && actionableReviewCount > 0)) && (
                  <div className="task-destination-links flex flex-wrap gap-x-4">
                    {reviewHref && actionableReviewCount > 0 && (
                      <a href={reviewHref}>
                        {t("待我处理 · {count} 条", "Needs my attention · {count}", {
                          count: actionableReviewCount,
                        })}
                      </a>
                    )}
                    {resultsHref && <a href={resultsHref}>{t("查看结果", "View results")}</a>}
                  </div>
                )}
                <span className={cn("task-status-badge", TASK_BADGE_STYLE[snapshot.status])}>
                  <span role="status" aria-label={t("任务状态", "Task status")}>
                    {statusLabels[snapshot.status]}
                  </span>{" "}
                  ·{" "}
                  {t("{completed} / {total} 步完成", "{completed} / {total} steps completed", {
                    completed: snapshot.completedSteps,
                    total: snapshot.totalSteps,
                  })}
                </span>
              </div>
              {snapshot.deliverable && (
                <p className="text-sm text-muted-foreground">
                  {t("计划交付物 · {name}", "Planned deliverable · {name}", {
                    name: snapshot.deliverable,
                  })}
                </p>
              )}
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="task-conversation-column flex min-w-0 flex-1 flex-col">
                  <section
                    className="task-progress-panel"
                    aria-label={t("子任务进度（只读）", "Subtask progress (read-only)")}
                  >
                    <div className="task-step-canvas">
                      <p className="pb-2 text-xs text-muted-foreground">
                        {t("本次任务步骤", "Task steps")}
                      </p>
                      <StepGraph
                        graph={snapshot.graph}
                        compact={renderGoalStepDetails !== undefined}
                        selectedStepId={selectedStepId}
                        onSelectStep={(stepId) => focusStep(selectedTaskId, stepId)}
                      />
                    </div>
                    {!renderGoalStepDetails && !manualStepSelected && (
                      <ActivityRail
                        ref={selectedDetails}
                        feedTitle={t("{task} 运行活动", "{task} run activity", {
                          task: taskDisplayTitle(
                            snapshot.title,
                            snapshot.taskId,
                            t("任务", "Task"),
                          ),
                        })}
                        activities={
                          selectedAttempt
                            ? (selectedAttempt.current?.activities ?? [])
                            : snapshot.activities
                        }
                        agentTrail={
                          selectedAttempt
                            ? selectedAttempt.current?.agentTrail
                            : snapshot.agentTrail
                        }
                        attemptDetails={selectedAttempt}
                        stepIds={stepIds}
                        steps={snapshot.graph.steps.map(({ id, title }) => ({ id, title }))}
                        focusedStepId={selectedStep?.id ?? null}
                        onJumpToStep={(stepId) => focusStep(selectedTaskId, stepId)}
                        onClearStepFocus={() => focusStep(selectedTaskId, null)}
                        onRetryAgentTrail={() => setSnapshotAttempt((attempt) => attempt + 1)}
                      />
                    )}
                  </section>
                  {(renderGoalStepDetails || renderManualStepDetails) && selectedStep && (
                    <section
                      ref={selectedDetails}
                      tabIndex={-1}
                      className="task-step-details"
                      aria-label={t("节点运行详情", "Node execution details")}
                    >
                      {renderManualStepDetails?.({
                        step: selectedStep,
                        snapshot,
                        close: () => focusStep(selectedTaskId, null),
                        select: (id) => focusStep(selectedTaskId, id),
                        retryActivity: () => setSnapshotAttempt((attempt) => attempt + 1),
                      }) ??
                        renderGoalStepDetails?.(
                          selectedStep,
                          () => focusStep(selectedTaskId, null),
                          (id) => focusStep(selectedTaskId, id),
                        ) ?? (
                          <div className="task-gate-details">
                            <div className="product-title-row">
                              <h3>{selectedStep.title}</h3>
                              <button
                                type="button"
                                className="product-button"
                                onClick={() => focusStep(selectedTaskId, null)}
                              >
                                {t("收起运行详情", "Close execution details")}
                              </button>
                            </div>
                            <p>
                              {selectedStep.agentName} ·{" "}
                              {selectedStep.status === "done"
                                ? t("已完成", "Completed")
                                : selectedStep.status === "waiting-review"
                                  ? t("等待评审", "Waiting for review")
                                  : t("待开始", "Pending")}
                            </p>
                            {selectedAttempt?.current && (
                              <AttemptExecution evidence={selectedAttempt.current} />
                            )}
                            {selectedStep.kind === "humanReview" && reviewHref && (
                              <a href={reviewHref}>{t("查看评审", "View reviews")}</a>
                            )}
                          </div>
                        )}
                    </section>
                  )}
                  {!renderGoalStepDetails &&
                  selectedStepId &&
                  snapshot.conversations.some(
                    (c) => c.scope.kind === "step-thread" && c.scope.stepId === selectedStepId,
                  ) ? (
                    <div className="flex items-center gap-3 pt-3">
                      <span className="text-xs text-muted-foreground">
                        {t("已选中步骤", "Selected step")}
                      </span>
                      <button
                        type="button"
                        data-testid="enter-step-conversation"
                        onClick={() => {
                          const descriptor = snapshot.conversations.find(
                            (c) =>
                              c.scope.kind === "step-thread" && c.scope.stepId === selectedStepId,
                          );
                          if (descriptor) {
                            setScopeByTask((prev) =>
                              new Map(prev).set(
                                selectedTaskId,
                                conversationScopeKey(descriptor.scope),
                              ),
                            );
                            bumpStore();
                          }
                        }}
                        className="rounded-lg border border-border px-3 py-1 text-xs hover:bg-hover"
                      >
                        {t("查看步骤记录", "View step conversation")}
                      </button>
                      <button
                        type="button"
                        onClick={() => focusStep(selectedTaskId, null)}
                        className="rounded-lg border border-border px-3 py-1 text-xs hover:bg-hover"
                      >
                        {t("取消聚焦", "Clear step focus")}
                      </button>
                    </div>
                  ) : null}
                  {!renderGoalStepDetails && (
                    <ConversationPanel
                      rootConversation={showRoot ? rootConversation : undefined}
                      readOnly={readOnly}
                      conversations={snapshot.conversations}
                      activeScopeKey={activeScopeKey}
                      onScopeChange={(scope) => {
                        setScopeByTask((prev) =>
                          new Map(prev).set(scope.taskId, conversationScopeKey(scope)),
                        );
                        bumpStore();
                      }}
                      store={store}
                      composerPlaceholder={t(
                        "询问或补充 {task} 的任务材料...",
                        "Ask about or add materials for {task}…",
                        {
                          task: taskDisplayTitle(
                            snapshot.title,
                            snapshot.taskId,
                            t("任务", "Task"),
                          ),
                        },
                      )}
                      onDraftChange={bumpStore}
                      onSend={handleSend}
                      onRetry={handleRetrySend}
                      historyControls={
                        !showRoot && (
                          <>
                            {historyError && (
                              <div role="alert">
                                {historyError}
                                <button
                                  type="button"
                                  onClick={() => setHistoryAttempt((value) => value + 1)}
                                >
                                  {t("重新读取会话", "Reload conversation")}
                                </button>
                              </div>
                            )}
                            {ports?.conversations.readHistoryPage && (
                              <nav
                                aria-label={t("会话分页", "Conversation pages")}
                                className="flex items-center gap-3 py-2"
                              >
                                <button
                                  type="button"
                                  className="rounded-lg border border-border px-3 py-1 text-xs hover:bg-hover disabled:opacity-50"
                                  disabled={
                                    historyPages?.scopeKey !== activeScopeKey ||
                                    historyPages.cursors.length < 2
                                  }
                                  onClick={() =>
                                    setHistoryPages(
                                      (current) =>
                                        current && {
                                          ...current,
                                          cursors: current.cursors.slice(0, -1),
                                        },
                                    )
                                  }
                                >
                                  {t("较早记录", "Earlier messages")}
                                </button>
                                <span>
                                  {t("第 {page} 页", "Page {page}", {
                                    page:
                                      historyPages?.scopeKey === activeScopeKey
                                        ? historyPages.cursors.length
                                        : 1,
                                  })}
                                </span>
                                <button
                                  type="button"
                                  className="rounded-lg border border-border px-3 py-1 text-xs hover:bg-hover disabled:opacity-50"
                                  disabled={
                                    historyPage?.request !== historyRequest ||
                                    !historyPage.nextCursor
                                  }
                                  onClick={() => {
                                    const next =
                                      historyPage?.request === historyRequest
                                        ? historyPage.nextCursor
                                        : null;
                                    if (!next) return;
                                    const cursors =
                                      historyPages?.scopeKey === activeScopeKey
                                        ? historyPages.cursors
                                        : [undefined];
                                    if (
                                      cursors.some(
                                        (cursor) => JSON.stringify(cursor) === JSON.stringify(next),
                                      )
                                    ) {
                                      setHistoryError("paging");
                                      return;
                                    }
                                    setHistoryPages({
                                      scopeKey: activeScopeKey,
                                      cursors: [...cursors, next],
                                    });
                                  }}
                                >
                                  {t("后续记录", "Newer messages")}
                                </button>
                              </nav>
                            )}
                          </>
                        )
                      }
                    />
                  )}
                </div>
              </div>
            </div>
          ) : runtime.phase === "loading" || runtime.phase === "idle" ? (
            <p className="py-10 text-sm text-muted-foreground">{t("正在加载任务…", "Loading…")}</p>
          ) : null}
          {snapshot && reviewSlot ? (
            <div className="task-output-grid grid gap-3 py-3">{reviewSlot}</div>
          ) : null}
        </main>
        {projectChat && (
          <aside
            ref={rightAside}
            id={conversationId}
            tabIndex={-1}
            className={cn("task-followup", conversationCollapsed && "task-rail-collapsed")}
            role="region"
            aria-label={t("项目群聊", "Project chat")}
          >
            {conversationCollapsed && (
              <button
                ref={rightReopen}
                type="button"
                className="task-rail-toggle task-rail-reopen"
                aria-expanded={false}
                aria-controls={conversationBodyId}
                aria-label={t("展开右栏", "Expand right sidebar")}
                onClick={() => {
                  focusRail.current = "right";
                  setConversationCollapsed(false);
                }}
              >
                <span aria-hidden="true">◂</span>
              </button>
            )}
            {/* Hidden rather than unmounted: unsent input, pinned step and scroll survive. */}
            <TaskRailProvider
              controlsId={conversationBodyId}
              expanded={!conversationCollapsed}
              collapseRightRail={() => {
                focusRail.current = "right";
                setConversationCollapsed(true);
                if (compact()) setNavigationCollapsed(true);
              }}
            >
              <div
                id={conversationBodyId}
                className="task-followup-body"
                hidden={conversationCollapsed}
              >
                {projectChat}
              </div>
            </TaskRailProvider>
          </aside>
        )}
      </div>
    </div>
  );
}
