import type { SubmitWorkbenchRoleChat, WorkbenchProjectChat } from "@t3tools/contracts";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useCopy } from "../i18n/LanguageProvider";
import { ResourceMessage } from "../product-shell/ProductShell";
import { GoalMarkdown } from "./GoalMarkdown";
import { RoleChatComposer } from "./RoleChatComposer";
import { productClient } from "./productClient";
import { routeHref } from "./productRoutes";
import { adjustmentActionLabel } from "./RootGoalAdjustment";
import { useResource } from "./useResource";

function useProjectChat(projectId: string, routeKey: string) {
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const page = useRef<WorkbenchProjectChat | undefined>(undefined);
  const older = useRef<number | undefined>(undefined);
  const [visiblePage, setVisiblePage] = useState<WorkbenchProjectChat>();
  const load = useCallback(
    async (signal: AbortSignal) => {
      const current = page.current;
      const before = older.current;
      const next = await productClient.projectChat(
        projectId,
        signal,
        before !== undefined
          ? { before }
          : current?.after !== undefined
            ? { after: current.after }
            : undefined,
      );
      if (signal.aborted) return next;
      older.current = undefined;
      if (!current) {
        page.current = { ...next, after: next.after ?? 0 };
      } else if (before !== undefined) {
        const { before: _previous, ...rest } = current;
        page.current = {
          ...rest,
          ...(next.before !== undefined && { before: next.before }),
          messages: [...next.messages, ...current.messages],
        };
      } else if (next.messages.length && next.after !== undefined) {
        page.current = {
          ...current,
          after: next.after,
          messages: [...current.messages, ...next.messages],
        };
      }
      if (page.current !== current) setVisiblePage(page.current);
      return page.current!;
    },
    [projectId],
  );
  const { resource, pending, retry } = useResource(load, `${routeKey}:${revision}`);
  const scrollRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (pending) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, 4_000);
    window.addEventListener("online", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("online", refresh);
    };
  }, [pending, refresh]);
  return {
    projectId,
    resource,
    visiblePage,
    pending,
    retry,
    scrollRef,
    refresh,
    loadOlder(before: number) {
      older.current = before;
      refresh();
    },
  };
}

const ProjectChatContext = createContext<ReturnType<typeof useProjectChat> | null>(null);

const stepScopeKey = (taskId: string, stepId: string, attempt: number) =>
  `step:${taskId}:${stepId}:${attempt}`;

function useProjectRouterState() {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(new Map());
  const [lastKey, setLastKey] = useState<string>();
  const [pinnedStep, setPinnedStep] = useState<
    { taskId: string; stepId: string; attempt: number } | undefined
  >();
  return {
    // The composer resumes the most recent unsent draft of the same object when
    // the page-derived scope has none: drafts keep their original scope (story 7)
    // without leaking across tasks.
    draft(...keys: (string | undefined)[]) {
      const primary = keys.find((key) => key !== undefined);
      const prefix = primary ? primary.slice(0, -1) : "";
      const candidates = [
        ...(lastKey && lastKey.startsWith(prefix) ? [lastKey] : []),
        ...keys.filter((key) => key !== undefined && key !== lastKey),
      ];
      for (const key of candidates) if (drafts.get(key)) return drafts.get(key);
      return undefined;
    },
    setDraft(key: string, text: string) {
      setLastKey(key);
      setDrafts((prev) => new Map(prev).set(key, text));
    },
    pinnedStep,
    pinStep(scope: { taskId: string; stepId: string; attempt: number } | undefined) {
      setPinnedStep(scope);
    },
  };
}

const ProjectRouterContext = createContext<ReturnType<typeof useProjectRouterState> | null>(null);

export function useRouterDraft(key: string, fallbackKeys: readonly string[] = []) {
  const router = useContext(ProjectRouterContext);
  return [
    router?.draft(key, ...fallbackKeys),
    useCallback(
      (text: string) => router?.setDraft(key, text),
      [router, key],
    ),
  ] as const;
}

export function usePinnedStepScope() {
  return useContext(ProjectRouterContext)?.pinnedStep;
}

export function usePinStepScope() {
  return useContext(ProjectRouterContext)?.pinStep;
}

export function ProjectChatScope({
  projectId,
  routeKey = "",
  children,
}: {
  projectId: string;
  routeKey?: string;
  children: ReactNode;
}) {
  const chat = useProjectChat(projectId, routeKey);
  const router = useProjectRouterState();
  return (
    <ProjectChatContext.Provider value={chat}>
      <ProjectRouterContext.Provider value={router}>{children}</ProjectRouterContext.Provider>
    </ProjectChatContext.Provider>
  );
}

export function ProjectChat({
  task,
  taskTitle,
  onNewTask,
  taskActions,
  stepScopes,
  children,
}: {
  task?: SubmitWorkbenchRoleChat["task"];
  taskTitle?: string;
  onNewTask?: () => void;
  taskActions?: ReactNode;
  stepScopes?: readonly {
    taskId: string;
    stepId: string;
    attempt: number;
    label: string;
  }[];
  children?: ReactNode;
}) {
  const t = useCopy();
  const [roleComposerOpen, setRoleComposerOpen] = useState(false);
  const pinnedStep = usePinnedStepScope();
  const pinStep = usePinStepScope();
  const { projectId, resource, visiblePage, pending, retry, scrollRef, loadOlder, refresh } =
    useContext(ProjectChatContext)!;
  const messages = visiblePage?.messages;
  const answered = new Set(
    messages?.flatMap((message) => ("questionId" in message ? [message.questionId] : [])),
  );
  const before = visiblePage?.before;
  const lastId = messages?.at(-1)?.id;
  const history = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = history.current;
    if (element && lastId) element.scrollTop = scrollRef.current ?? element.scrollHeight;
  }, [lastId, scrollRef]);
  return (
    <div className="goal-thread">
      <div className="goal-thread-header">
        <h2>{t("项目群聊", "Project chat")}</h2>
        {taskTitle && (
          <span>{t("当前任务 · {task}", "Current task · {task}", { task: taskTitle })}</span>
        )}
        {taskActions}
        {stepScopes?.map((scope) => {
          const active = pinnedStep?.taskId === scope.taskId && pinnedStep.stepId === scope.stepId;
          return (
            <button
              key={stepScopeKey(scope.taskId, scope.stepId, scope.attempt)}
              type="button"
              className="product-button"
              aria-pressed={active}
              onClick={() =>
                pinStep?.(
                  active
                    ? undefined
                    : { taskId: scope.taskId, stepId: scope.stepId, attempt: scope.attempt },
                )
              }
            >
              {scope.label}
            </button>
          );
        })}
        {onNewTask && (
          <button type="button" className="product-button" onClick={onNewTask}>
            {t("新建任务", "New task")}
          </button>
        )}
        <button
          type="button"
          className="product-button"
          aria-expanded={roleComposerOpen}
          onClick={() => setRoleComposerOpen((open) => !open)}
        >
          {t("@ AI 岗位", "@ AI role")}
        </button>
      </div>
      <div
        ref={history}
        className="goal-thread-history project-chat-history"
        onScroll={({ currentTarget }) => {
          scrollRef.current =
            currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 64
              ? undefined
              : currentTarget.scrollTop;
        }}
      >
        <ResourceMessage resource={resource} retry={retry} />
        {before !== undefined && (
          <button
            className="product-button"
            type="button"
            disabled={pending}
            onClick={() => loadOlder(before)}
          >
            {t("加载更早的消息", "Load older messages")}
          </button>
        )}
        {messages?.length ? (
          <ol
            className="goal-thread-messages"
            aria-label={t("项目群聊记录", "Project chat history")}
          >
            {messages.map((message) => {
              const destination = message.step
                ? {
                    section: message.kind === "review" ? ("review" as const) : ("step" as const),
                    stepId: message.step.id,
                    attempt: message.step.attempt,
                  }
                : message.kind === "delivery"
                  ? {
                      section: "results" as const,
                      ...(message.resultId && { resultId: message.resultId }),
                    }
                  : undefined;
              const user =
                message.kind === "user" ||
                message.kind === "adjustment_request" ||
                message.kind === "role_question" ||
                message.kind === "role_feedback";
              const speaker =
                "roleName" in message
                  ? user
                    ? `@${message.roleName}`
                    : message.roleName
                  : user
                    ? t("用户", "User")
                    : message.actorId === "workbench"
                      ? t("工作台", "Workbench")
                      : (message.actorName ?? t("根岗位", "Root role"));
              return (
                <li key={message.id} data-role={user ? "user" : "assistant"}>
                  <p className="goal-thread-speaker">{speaker}</p>
                  {message.kind === "role_question" && !answered.has(message.id) && (
                    <p role="status">{t("正在回答…", "Answering…")}</p>
                  )}
                  {message.kind === "role_failed" && <p>{t("回答失败", "Answer failed")}</p>}
                  {message.kind === "role_feedback" && <p>{t("已保存反馈", "Feedback saved")}</p>}
                  {message.kind === "review" && <p>{t("已请求评审", "Review requested")}</p>}
                  {message.kind === "blocked" && <p>{t("任务受阻", "Task blocked")}</p>}
                  {"adjustment" in message && message.adjustment && (
                    <>
                      <p>{adjustmentActionLabel(t, message.adjustment.action)}</p>
                      {message.kind === "adjustment_confirmed" && (
                        <p>{t("根岗位已确认", "Confirmed by root role")}</p>
                      )}
                      {message.kind === "adjustment_clarification" && (
                        <p>{t("根岗位请求补充说明", "Root role requested clarification")}</p>
                      )}
                      {message.kind === "adjustment_failed" && (
                        <p>{t("任务调整未执行", "Adjustment did not run")}</p>
                      )}
                      <p className="product-muted break-all">
                        {t(
                          "目标岗位 {role} · 计划版本 {version}",
                          "Target role {role} · Plan revision {version}",
                          {
                            role: message.adjustment.nodeId,
                            version: message.adjustment.planVersionId,
                          },
                        )}
                      </p>
                      <p className="product-muted break-all">
                        {t("影响范围 {scope}", "Affected steps and reviews {scope}", {
                          scope: message.adjustment.affectedStepIds.join(", "),
                        })}
                      </p>
                    </>
                  )}
                  {"adjustment" in message && message.adjustment?.resultingPlanVersionId && (
                    <p className="product-muted break-all">
                      {t("新计划版本 {version}", "New plan revision {version}", {
                        version: message.adjustment.resultingPlanVersionId,
                      })}
                    </p>
                  )}
                  <GoalMarkdown text={message.text} />
                  {message.taskId && (
                    <a
                      href={routeHref({
                        page: message.taskKind === "manual" ? "task" : "goal-task",
                        projectId: message.projectId,
                        taskId: message.taskId,
                        ...(destination && { destination }),
                      })}
                    >
                      {destination?.section === "review"
                        ? t("查看评审", "View review")
                        : destination?.section === "results"
                          ? t("查看交付", "View delivery")
                          : destination?.section === "step"
                            ? t("查看步骤尝试", "View step attempt")
                            : t("查看任务", "View task")}
                    </a>
                  )}
                </li>
              );
            })}
          </ol>
        ) : (
          messages && <p className="product-muted">{t("暂无消息。", "No messages yet.")}</p>
        )}
      </div>
      {roleComposerOpen && (
        <RoleChatComposer
          key={task?.taskId ?? projectId}
          projectId={projectId}
          task={task}
          onSent={refresh}
        />
      )}
      {children}
    </div>
  );
}

export function useRefreshProjectChat() {
  return useContext(ProjectChatContext)!.refresh;
}
