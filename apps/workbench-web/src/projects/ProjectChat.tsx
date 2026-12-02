import type { WorkbenchProjectChat } from "@t3tools/contracts";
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
  return <ProjectChatContext.Provider value={chat}>{children}</ProjectChatContext.Provider>;
}

export function ProjectChat({
  taskTitle,
  onNewTask,
  taskActions,
  children,
}: {
  taskTitle?: string;
  onNewTask?: () => void;
  taskActions?: ReactNode;
  children?: ReactNode;
}) {
  const t = useCopy();
  const { resource, visiblePage, pending, retry, scrollRef, loadOlder } =
    useContext(ProjectChatContext)!;
  const messages = visiblePage?.messages;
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
        {onNewTask && (
          <button type="button" className="product-button" onClick={onNewTask}>
            {t("新建任务", "New task")}
          </button>
        )}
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
              const user = message.kind === "user" || message.kind === "adjustment_request";
              return (
                <li key={message.id} data-role={user ? "user" : "assistant"}>
                  <p className="goal-thread-speaker">
                    {user
                      ? t("用户", "User")
                      : message.actorId === "workbench"
                        ? t("工作台", "Workbench")
                        : (message.actorName ?? t("根岗位", "Root role"))}
                  </p>
                  {message.kind === "review" && <p>{t("已请求评审", "Review requested")}</p>}
                  {message.kind === "blocked" && <p>{t("任务受阻", "Task blocked")}</p>}
                  {message.adjustment && (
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
                  {message.adjustment?.resultingPlanVersionId && (
                    <p className="product-muted break-all">
                      {t("新计划版本 {version}", "New plan revision {version}", {
                        version: message.adjustment.resultingPlanVersionId,
                      })}
                    </p>
                  )}
                  <GoalMarkdown text={message.text} />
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
                </li>
              );
            })}
          </ol>
        ) : (
          messages && <p className="product-muted">{t("暂无消息。", "No messages yet.")}</p>
        )}
      </div>
      {children}
    </div>
  );
}

export function useRefreshProjectChat() {
  return useContext(ProjectChatContext)!.refresh;
}
