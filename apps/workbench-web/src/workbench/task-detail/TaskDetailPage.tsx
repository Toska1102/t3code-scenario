import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TaskDetailHistoryCursor } from "@t3tools/contracts";
import { useCopy } from "../../i18n/LanguageProvider";

import type { ConversationScope } from "./domain";
import { conversationScopeKey, isRootConversation, TASK_STATUS_LABEL } from "./domain";
import { createConversationStore } from "./conversations";
import { initialTaskRuntime, reduceTaskRuntime, type TaskRuntimeState } from "./runtime";
import type { TeamInfo, TaskDetailPorts, TaskSummary } from "./ports";
import { ActivityRail } from "./ActivityRail";
import { ConversationPanel } from "./ConversationPanel";
import { StepGraph } from "./StepGraph";
import { cn } from "./cn";
import "./taskDetail.css";

export interface TaskDetailPageProps {
  readonly projectName: string;
  readonly team: TeamInfo;
  readonly tasks: readonly TaskSummary[];
  readonly selectedTaskId: string;
  readonly onSelectTask: (taskId: string) => void;
  readonly ports: TaskDetailPorts;
  readonly agentAvailability?: string;
  readonly onBackToProject: () => void;
  readonly onOpenAgentConnections: () => void;
  /** Review area owned by the review flow; rendered between the graph and conversations. */
  readonly reviewSlot?: ReactNode;
  /** Results area owned by the delivery flow; rendered next to the review slot. */
  readonly resultsSlot?: ReactNode;
  readonly rootConversation?: ReactNode;
  readonly taskListNotice?: ReactNode;
  readonly readOnly?: boolean;
  readonly showNavigation?: boolean;
  readonly refreshToken?: number;
  readonly onSnapshot?: (snapshot: import("./domain").TaskDetailSnapshot) => void;
  readonly onViewWorkflow?: () => void;
  readonly onRedispatch?: () => void;
  readonly onOpenOrganization?: () => void;
  readonly onDescribeGoal?: () => void;
  readonly onOpenProjectSettings?: () => void;
  readonly workflowHref?: string;
  readonly redispatchHref?: string;
}

const shortTaskId = (title: string): string => /#\S+/.exec(title)?.[0] ?? "";

const TASK_BADGE_STYLE: Record<TaskSummary["status"], string> = {
  done: "text-[#1cca5b]",
  "awaiting-review": "text-[#ffcf66]",
  "pending-delivery": "text-[#ffcf66]",
  running: "text-cyan-300",
  failed: "text-red-300",
};

export function TaskDetailPage({
  projectName,
  team,
  tasks,
  selectedTaskId,
  onSelectTask,
  ports,
  agentAvailability,
  onBackToProject,
  onOpenAgentConnections,
  reviewSlot,
  resultsSlot,
  rootConversation,
  taskListNotice,
  readOnly = false,
  showNavigation = true,
  refreshToken = 0,
  onSnapshot,
  onViewWorkflow,
  onRedispatch,
  onOpenOrganization,
  onDescribeGoal,
  onOpenProjectSettings,
  workflowHref,
  redispatchHref,
}: TaskDetailPageProps) {
  const t = useCopy();
  const [runtimes, setRuntimes] = useState<ReadonlyMap<string, TaskRuntimeState>>(
    () => new Map([[selectedTaskId, initialTaskRuntime(selectedTaskId)]]),
  );
  const runtime = runtimes.get(selectedTaskId) ?? initialTaskRuntime(selectedTaskId);
  const snapshot = runtime.snapshot;

  // The store is a mutable cache outside React; storeVersion bumps force re-render.
  const store = useMemo(() => createConversationStore(), []);
  const [, setStoreVersion] = useState(0);
  const bumpStore = useCallback(() => setStoreVersion((v) => v + 1), []);

  // Selected step is kept per task, so switching tasks preserves each task's focus.
  const [stepFocusByTask, setStepFocusByTask] = useState<ReadonlyMap<string, string | null>>(
    () => new Map(),
  );
  const selectedStepId = stepFocusByTask.get(selectedTaskId) ?? null;
  const [scopeByTask, setScopeByTask] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [historyError, setHistoryError] = useState<string>();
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
          const next = await ports.snapshot.fetchSnapshot(selectedTaskId);
          if (!active) return;
          updateRuntime(selectedTaskId, { type: "snapshot-loaded", snapshot: next });
          onSnapshot?.(next);
        } catch (error) {
          if (!active) return;
          updateRuntime(selectedTaskId, {
            type: "transport-failed",
            message: error instanceof Error ? error.message : "加载失败",
          });
        }
      }
      loading = false;
    }
    const subscription = ports.events.subscribe(selectedTaskId, {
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
  const activeScope = useMemo(() => {
    if (!snapshot || !activeScopeKey) return null;
    return (
      snapshot.conversations.find((c) => conversationScopeKey(c.scope) === activeScopeKey)?.scope ??
      snapshot.conversations[0]?.scope ??
      null
    );
  }, [snapshot, activeScopeKey]);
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
    if (!activeScope) return;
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
        if (active) setHistoryError(cause instanceof Error ? cause.message : "无法读取会话记录。");
      },
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [historyRequest, ports, store, bumpStore]);

  const handleSend = useCallback(
    (scope: ConversationScope, text: string) => {
      if (readOnly || !store.canSend(scope, text)) return;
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
      if (readOnly || !store.canSend(scope, text)) return;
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
      setStepFocusByTask((prev) => new Map(prev).set(taskId, stepId));
    },
    [setStepFocusByTask],
  );

  const selectTask = useCallback(
    (taskId: string) => {
      onSelectTask(taskId);
    },
    [onSelectTask],
  );

  const stepIds = useMemo(
    () => new Set(snapshot?.graph.steps.map((step) => step.id) ?? []),
    [snapshot],
  );

  return (
    <div
      className="workbench-task-detail flex h-full min-h-0 flex-col bg-[#0A0F1A] text-[#F3F4F7]"
      role="region"
      aria-label={
        readOnly
          ? t("任务详情（内部会话只读）", "Task details (internal conversation is read-only)")
          : t("任务详情", "Task details")
      }
    >
      {showNavigation && (
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[#2A384B] bg-[#101927] px-4 py-4 sm:px-6">
          <div className="flex items-center gap-2 text-sm">
            <span className="flex h-8 w-8 items-center justify-center rounded-full border border-cyan-300/40 font-semibold text-cyan-300">
              A
            </span>
            <span className="font-semibold">{projectName}</span>
            <span className="text-[#9AA8BC]">/</span>
            <span className="text-[#9AA8BC]">具体任务</span>
          </div>
          <div className="flex items-center gap-3">
            {onOpenProjectSettings && (
              <button type="button" onClick={onOpenProjectSettings}>
                {t("项目设置", "Project settings")}
              </button>
            )}
            <button
              type="button"
              onClick={onBackToProject}
              className="rounded-lg border border-[#2A384B] bg-[#0A0F1A] px-4 py-2.5 text-sm hover:bg-[#16233A]"
            >
              返回项目详情
            </button>
            <button
              type="button"
              onClick={onOpenAgentConnections}
              className="rounded-lg border border-[#2A384B] bg-[#0A0F1A] px-4 py-2.5 text-sm hover:bg-[#16233A]"
            >
              Agent 连接
              {agentAvailability ? (
                <span className="ml-2 text-[#9AA8BC]">{agentAvailability}</span>
              ) : null}
            </button>
          </div>
        </header>
      )}
      <div className="flex min-h-0 flex-1">
        <aside className="task-sidebar hidden w-[361px] shrink-0 flex-col border-r border-[#2A384B] bg-[#101A29] lg:flex">
          <section className="border-b border-[#2A384B] p-5">
            <h2 className="text-sm font-semibold">团队管理</h2>
            <dl className="mt-4 space-y-2 text-sm">
              <div className="flex gap-6">
                <dt className="text-[#9AA8BC]">团队名称</dt>
                <dd>{team.name}</dd>
              </div>
              <div className="flex gap-6">
                <dt className="shrink-0 text-[#9AA8BC]">团队描述</dt>
                <dd className="min-w-0">{team.description}</dd>
              </div>
              {team.establishedAt && (
                <div className="flex gap-6">
                  <dt className="text-[#9AA8BC]">建立时间</dt>
                  <dd>{team.establishedAt}</dd>
                </div>
              )}
              <div className="flex items-center justify-between">
                {team.nodeCount !== undefined && (
                  <dt className="text-[#9AA8BC]">{team.nodeCount} 个节点</dt>
                )}
                <dd>
                  <button
                    type="button"
                    onClick={onOpenOrganization}
                    disabled={!onOpenOrganization}
                    className="rounded-lg border border-[#2A384B] px-3 py-1.5 text-xs hover:bg-[#16233A]"
                  >
                    {t("组织架构", "Organization")}
                  </button>
                </dd>
              </div>
            </dl>
            {!showNavigation && onOpenProjectSettings && (
              <button
                type="button"
                className="task-project-settings"
                onClick={onOpenProjectSettings}
              >
                {t("项目设置", "Project settings")}
              </button>
            )}
          </section>
          <section className="flex min-h-0 flex-1 flex-col p-5">
            <div className="flex flex-wrap items-center justify-between gap-x-2">
              <h2 className="text-sm font-semibold">{t("项目任务", "Project tasks")}</h2>
              <button
                type="button"
                onClick={onDescribeGoal}
                disabled={!onDescribeGoal}
                className="text-xs text-cyan-300"
              >
                + 描述要做的事
              </button>
            </div>
            {taskListNotice}
            <ul className="m-0 mt-3 list-none space-y-2 overflow-auto p-0">
              {tasks.map((summary) => {
                const task = runtimes.get(summary.taskId)?.snapshot ?? summary;
                const selected = task.taskId === selectedTaskId;
                return (
                  <li key={task.taskId}>
                    <button
                      type="button"
                      data-task-id={task.taskId}
                      aria-current={selected ? "true" : undefined}
                      onClick={() => selectTask(task.taskId)}
                      className={cn(
                        "flex w-full items-center justify-between gap-3 rounded-xl border px-4 py-3 text-left",
                        selected
                          ? "border-cyan-300/70 bg-[#12233A]"
                          : "border-[#2A384B] bg-[#0D1524] hover:bg-[#122036]",
                      )}
                    >
                      <span className="min-w-0">
                        <span className="block text-sm font-medium">{task.title}</span>
                        {!shortTaskId(task.title) && (
                          <span className="mt-1 block text-xs text-[#9AA8BC]">#{task.taskId}</span>
                        )}
                      </span>
                      <span
                        className={cn(
                          "task-status-badge",
                          TASK_BADGE_STYLE[task.status],
                        )}
                      >
                        {task.status === "pending-delivery"
                          ? t("待保存正式结果", "Waiting to save formal results")
                          : TASK_STATUS_LABEL[task.status]}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        </aside>
        <main className="task-main flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-4 sm:px-6">
          <label className="task-mobile-picker flex items-center gap-2 py-2 text-sm lg:hidden">
            <span className="shrink-0">{t("项目任务", "Project tasks")}</span>
            <select
              aria-label={t("项目任务", "Project tasks")}
              value={selectedTaskId}
              onChange={(event) => selectTask(event.target.value)}
            >
              {tasks.map((task) => (
                <option key={task.taskId} value={task.taskId}>
                  {task.title} {shortTaskId(task.title) ? "" : `#${task.taskId}`}
                </option>
              ))}
            </select>
          </label>
          {taskListNotice && <div className="lg:hidden">{taskListNotice}</div>}
          {onOpenOrganization && (
            <button
              type="button"
              className="task-project-settings self-start lg:hidden"
              onClick={onOpenOrganization}
            >
              {t("组织架构", "Organization")}
            </button>
          )}
          <div className="task-toolbar flex flex-wrap items-center justify-between gap-3 border-b border-[#2A384B] py-4">
            <h2 className="border-b-2 border-cyan-300 pb-4 text-sm font-medium text-cyan-300">
              运行进度 · AgentTrail
            </h2>
            <div className="flex flex-wrap items-center gap-3">
              {snapshot ? (
                <span className="rounded-full border border-[#2A384B] px-3 py-1.5 text-xs text-[#9AA8BC]">
                  执行流程 · {snapshot.workflowVersion}
                </span>
              ) : null}
              {workflowHref ? (
                <a
                  href={workflowHref}
                  className="rounded-lg border border-[#2A384B] px-4 py-2 text-sm hover:bg-[#16233A]"
                >
                  {t("查看流程", "View workflow")}
                </a>
              ) : (
                <button
                  type="button"
                  onClick={onViewWorkflow}
                  disabled={!onViewWorkflow}
                  className="rounded-lg border border-[#2A384B] px-4 py-2 text-sm hover:bg-[#16233A]"
                >
                  {t("查看流程", "View workflow")}
                </button>
              )}
              {redispatchHref ? (
                <a
                  href={redispatchHref}
                  className="rounded-lg border border-[#2A384B] px-4 py-2 text-sm hover:bg-[#16233A]"
                >
                  用此流程再派一单
                </a>
              ) : (
                <button
                  type="button"
                  onClick={onRedispatch}
                  disabled={!onRedispatch}
                  className="rounded-lg border border-[#2A384B] px-4 py-2 text-sm hover:bg-[#16233A]"
                >
                  用此流程再派一单
                </button>
              )}
            </div>
          </div>
          {runtime.phase === "failed" ? (
            <div className="mt-6 rounded-lg border border-red-400/60 bg-red-400/10 p-4 text-sm">
              <p>暂时无法加载任务：{runtime.transportError}</p>
              <button
                type="button"
                onClick={() => setSnapshotAttempt((attempt) => attempt + 1)}
                className="mt-2 rounded-md border border-[#2A384B] px-3 py-1 text-xs hover:bg-[#16233A]"
              >
                重试
              </button>
            </div>
          ) : null}
          {snapshot ? (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="task-title flex items-center justify-between py-4">
                <h1 className="text-lg font-semibold">{snapshot.title}</h1>
                <span className={cn("task-status-badge", TASK_BADGE_STYLE[snapshot.status])}>
                  {snapshot.status === "pending-delivery"
                    ? t("待保存正式结果", "Waiting to save formal results")
                    : TASK_STATUS_LABEL[snapshot.status]}{" "}
                  · {snapshot.completedSteps} / {snapshot.totalSteps} 步完成
                </span>
              </div>
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="task-conversation-column flex min-w-0 flex-1 flex-col">
                  <div className="task-progress-panel">
                    <div className="task-step-canvas">
                      <p className="pb-2 text-xs text-[#9AA8BC]">本次任务步骤</p>
                      <StepGraph
                        graph={snapshot.graph}
                        selectedStepId={selectedStepId}
                        onSelectStep={(stepId) => focusStep(selectedTaskId, stepId)}
                      />
                    </div>
                    <ActivityRail
                      feedTitle={`${shortTaskId(snapshot.title)} 运行活动`}
                      activities={snapshot.activities}
                      agentTrail={snapshot.agentTrail}
                      stepIds={stepIds}
                      focusedStepId={selectedStepId}
                      onJumpToStep={(stepId) => focusStep(selectedTaskId, stepId)}
                      onClearStepFocus={() => focusStep(selectedTaskId, null)}
                      onRetryAgentTrail={() => setSnapshotAttempt((attempt) => attempt + 1)}
                    />
                  </div>
                  {selectedStepId ? (
                    <div className="flex items-center gap-3 pt-3">
                      <span className="text-xs text-[#9AA8BC]">已选中步骤</span>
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
                        className="rounded-lg border border-[#2A384B] px-3 py-1 text-xs hover:bg-[#16233A]"
                      >
                        查看步骤记录
                      </button>
                      <button
                        type="button"
                        onClick={() => focusStep(selectedTaskId, null)}
                        className="rounded-lg border border-[#2A384B] px-3 py-1 text-xs hover:bg-[#16233A]"
                      >
                        取消聚焦
                      </button>
                    </div>
                  ) : null}
                  {reviewSlot || resultsSlot ? (
                    <div className="task-output-grid grid gap-3 py-3">
                      {reviewSlot}
                      {resultsSlot}
                    </div>
                  ) : null}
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
                    composerPlaceholder={`询问或补充 ${shortTaskId(snapshot.title)} 的任务材料...`}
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
                                重新读取会话
                              </button>
                            </div>
                          )}
                          {ports.conversations.readHistoryPage && (
                            <nav
                              aria-label={t("会话分页", "Conversation pages")}
                              className="flex items-center gap-3 py-2"
                            >
                              <button
                                type="button"
                                className="rounded-lg border border-[#2A384B] px-3 py-1 text-xs hover:bg-[#16233A] disabled:opacity-50"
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
                                较早记录
                              </button>
                              <span>
                                第{" "}
                                {historyPages?.scopeKey === activeScopeKey
                                  ? historyPages.cursors.length
                                  : 1}{" "}
                                页
                              </span>
                              <button
                                type="button"
                                className="rounded-lg border border-[#2A384B] px-3 py-1 text-xs hover:bg-[#16233A] disabled:opacity-50"
                                disabled={
                                  historyPage?.request !== historyRequest || !historyPage.nextCursor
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
                                    setHistoryError("会话分页未前进，请重新读取。");
                                    return;
                                  }
                                  setHistoryPages({
                                    scopeKey: activeScopeKey,
                                    cursors: [...cursors, next],
                                  });
                                }}
                              >
                                后续记录
                              </button>
                            </nav>
                          )}
                        </>
                      )
                    }
                  />
                </div>
              </div>
            </div>
          ) : runtime.phase === "loading" || runtime.phase === "idle" ? (
            <p className="py-10 text-sm text-[#9AA8BC]">正在加载任务…</p>
          ) : null}
        </main>
      </div>
    </div>
  );
}
