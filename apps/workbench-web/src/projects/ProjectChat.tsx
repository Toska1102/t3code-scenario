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
import { useResource } from "./useResource";

function useProjectChat(projectId: string, routeKey: string) {
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const load = useCallback(
    (signal: AbortSignal) => productClient.projectChat(projectId, signal),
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
  return { resource, retry, scrollRef, refresh };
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
  children,
}: {
  taskTitle?: string;
  onNewTask?: () => void;
  children?: ReactNode;
}) {
  const t = useCopy();
  const { resource, retry, scrollRef } = useContext(ProjectChatContext)!;
  const messages = resource.status === "ready" ? resource.value.messages : undefined;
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
        {messages?.length ? (
          <ol
            className="goal-thread-messages"
            aria-label={t("项目群聊记录", "Project chat history")}
          >
            {messages.map((message) => {
              const destination =
                message.kind === "review" && message.step
                  ? {
                      section: "review" as const,
                      stepId: message.step.id,
                      attempt: message.step.attempt,
                    }
                  : message.kind === "delivery"
                    ? { section: "results" as const }
                    : undefined;
              return (
                <li key={message.id} data-role={message.kind === "user" ? "user" : "assistant"}>
                  <p className="goal-thread-speaker">
                    {message.kind === "user"
                      ? t("用户", "User")
                      : message.actorId === "workbench"
                        ? t("工作台", "Workbench")
                        : (message.actorName ?? t("根岗位", "Root role"))}
                  </p>
                  {message.kind === "review" && <p>{t("待评审", "Awaiting review")}</p>}
                  {message.kind === "blocked" && <p>{t("任务受阻", "Task blocked")}</p>}
                  <GoalMarkdown text={message.text} />
                  <a
                    href={routeHref({
                      page: "goal-task",
                      projectId: message.projectId,
                      taskId: message.taskId,
                      ...(destination && { destination }),
                    })}
                  >
                    {destination?.section === "review"
                      ? t("查看评审", "View review")
                      : destination?.section === "results"
                        ? t("查看交付", "View delivery")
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
