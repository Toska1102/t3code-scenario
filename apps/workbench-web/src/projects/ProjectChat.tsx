import type { SubmitWorkbenchRoleChat, WorkbenchProjectChat } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { useCopy } from "../i18n/LanguageProvider";
import { ResourceMessage } from "../product-shell/ProductShell";
import "../workbench/task-detail/taskDetail.css";
import { TaskRailCollapseButton } from "../workbench/task-detail/taskRail";
import { GoalMarkdown } from "./GoalMarkdown";
import { RoleChatComposer } from "./RoleChatComposer";
import { productClient, type Project } from "./productClient";
import { routeHref } from "./productRoutes";
import { adjustmentActionLabel } from "./RootGoalAdjustment";
import { detectTrigger } from "./taskComposer.logic";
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

type StepPin = { taskId: string; stepId: string; attempt: number };

function useRootRole(projectId: string, teamId: string | null) {
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (!teamId) return undefined;
      const { organization } = await productClient.organization(teamId, signal);
      const root = organization.nodes.find((node) => node.id === organization.rootNodeId);
      return root ? { id: root.id, name: root.name } : undefined;
    },
    [teamId],
  );
  return useResource(load, projectId);
}

/**
 * The awaiting-start preview card. Replies are ordinary discussion; only the
 * full-plan dialog on the task can authorize a start.
 */
function PreviewCardActions({
  projectId,
  teamId,
  taskId,
  replyTo,
  onSent,
}: {
  projectId: string;
  teamId: string | null;
  taskId: string | undefined;
  replyTo: string;
  onSent: () => void;
}) {
  const t = useCopy();
  const { resource: root } = useRootRole(projectId, teamId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [request, setRequest] = useState<{ text: string; id: string }>();
  const [reply, setReply] = useState<string>();
  const role = root.status === "ready" ? root.value : undefined;
  async function send(text: string) {
    if (busy || !role || !text) return;
    const pending = request?.text === text ? request : { text, id: SecureRandom.uuidV4Unsafe() };
    setRequest(pending);
    setBusy(true);
    setError(undefined);
    try {
      await productClient.submitRoleChat(projectId, {
        kind: "question",
        requestId: pending.id,
        roleId: role.id,
        text,
        replyTo,
      });
      setRequest(undefined);
      setReply(undefined);
      onSent();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("发送失败，请重试。", "Could not send. Try again."),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      {taskId && (
        <a
          className="product-button product-primary"
          href={routeHref({ page: "goal-task", projectId, taskId })}
        >
          {t("查看完整计划", "View full plan")}
        </a>
      )}{" "}
      <button
        type="button"
        className="product-button"
        aria-expanded={reply !== undefined}
        disabled={busy || !role}
        onClick={() => setReply(reply === undefined ? "" : undefined)}
      >
        {t("回复预览", "Reply to preview")}
      </button>
      {reply !== undefined && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void send(reply.trim());
          }}
        >
          <label className="product-composer-label">
            {t("回复预览", "Reply to preview")}
            <textarea
              value={reply}
              maxLength={100_000}
              disabled={busy}
              onChange={(event) => setReply(event.target.value)}
            />
          </label>
          <button type="submit" className="product-button" disabled={busy || !reply.trim()}>
            {t("发送回复", "Send reply")}
          </button>
        </form>
      )}
      {error && (
        <span className="product-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

/**
 * Legacy project-level suggestion cards. The router no longer emits them, and
 * project chat must not offer a direct adjustment: they stay readable as a
 * record of the original discussion, without a write button.
 */
function SuggestionCard({
  messageId,
  items,
}: {
  messageId: string;
  items: readonly {
    readonly taskId: string;
    readonly stepId?: string | undefined;
    readonly target: string;
    readonly source?: string | undefined;
  }[];
}) {
  const t = useCopy();
  return (
    <ol className="product-muted">
      {items.map((item) => (
        <li key={`${messageId}/${item.taskId}:${item.stepId ?? "task"}`}>
          {t("任务 {task}", "Task {task}", { task: item.taskId })}
          {item.stepId && t(" · 步骤 {step}", " · Step {step}", { step: item.stepId })} ·{" "}
          {item.target}
          {item.source && t("（来源 {source}）", " (Source {source})", { source: item.source })}
        </li>
      ))}
    </ol>
  );
}

function readStoredPin(projectId: string): StepPin | undefined {
  try {
    const value: unknown = JSON.parse(
      sessionStorage.getItem(`workbench:router-pin:${projectId}`) ?? "null",
    );
    return value &&
      typeof value === "object" &&
      "taskId" in value &&
      typeof value.taskId === "string" &&
      "stepId" in value &&
      typeof value.stepId === "string" &&
      "attempt" in value &&
      typeof value.attempt === "number"
      ? { taskId: value.taskId, stepId: value.stepId, attempt: value.attempt }
      : undefined;
  } catch {
    return undefined;
  }
}

function useProjectRouterState(projectId: string) {
  const [pinnedStep, setPinnedStep] = useState<StepPin | undefined>(() => readStoredPin(projectId));
  return {
    pinnedStep,
    pinStep(scope: StepPin | undefined) {
      setPinnedStep(scope);
      try {
        sessionStorage.setItem(`workbench:router-pin:${projectId}`, JSON.stringify(scope ?? null));
      } catch {}
    },
  };
}

const ProjectRouterContext = createContext<ReturnType<typeof useProjectRouterState> | null>(null);

export function usePinnedStepScope() {
  return useContext(ProjectRouterContext)?.pinnedStep;
}

export function usePinStepScope() {
  return useContext(ProjectRouterContext)?.pinStep;
}

/**
 * Finds an unsent draft stored under a different scope (spec §102): the draft
 * keeps its original scope, and the composer offers to move it to this page.
 */
function findForeignDraft(ownKey: string) {
  for (let index = 0; index < sessionStorage.length; index++) {
    const key = sessionStorage.key(index);
    if (!key || key === ownKey) continue;
    if (!(key.startsWith("workbench:root-draft:") || key.startsWith("workbench:router-draft:")))
      continue;
    const text = readStoredDraft(key);
    if (text.trim()) return { key, text };
  }
  return null;
}

export function ForeignDraftPrompt({
  ownKey,
  onMove,
}: {
  ownKey: string;
  onMove: (text: string) => void;
}) {
  const t = useCopy();
  const [foreign, setForeign] = useState(() => findForeignDraft(ownKey));
  if (foreign === null) return null;
  return (
    <p className="product-muted">
      {t("有一条来自其他范围的未发送草稿。", "An unsent draft from another scope is waiting.")}{" "}
      <button
        type="button"
        className="product-button"
        onClick={() => {
          onMove(foreign.text);
          sessionStorage.removeItem(foreign.key);
          setForeign(null);
        }}
      >
        {t("移到当前页面", "Move to this page")}
      </button>
    </p>
  );
}

function readStoredDraft(key: string): string {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return typeof value === "string"
      ? value
      : value && typeof value === "object" && "text" in value && typeof value.text === "string"
        ? value.text
        : "";
  } catch {
    return "";
  }
}

function storeStoredDraft(key: string, text: string) {
  try {
    sessionStorage.setItem(key, JSON.stringify(text));
  } catch {}
}

/**
 * Ordinary project-scope chat: a question addressed to the organization's
 * actual root node through the existing project-role question queue. No goal
 * or task is created; replies keep their project anchors.
 */
/** First-plan drafts have no run to replan; `=` is refused so the text stays put. */
export function startsReplan(text: string) {
  return text.trimStart().startsWith("=");
}

export function FirstPlanReplanHint() {
  const t = useCopy();
  return (
    <p className="product-error" role="alert">
      {t(
        "首版计划尚未确认，无需使用 =。请直接描述要修改的内容。",
        "The first plan is not confirmed yet, so = is not needed. Describe the change directly.",
      )}
    </p>
  );
}

function RouterOrdinaryComposer({
  projectId,
  teamId,
  task,
  onSent,
}: {
  projectId: string;
  teamId: string | null;
  /** Explicit object anchor (e.g. the draft route) — the server treats it as the target. */
  task?: SubmitWorkbenchRoleChat["task"];
  onSent: () => void;
}) {
  const t = useCopy();
  const storageKey = task
    ? `workbench:router-draft:${projectId}:${task.taskId}`
    : `workbench:router-draft:${projectId}`;
  const [text, setText] = useState(() => readStoredDraft(storageKey));
  const recipientKey = `workbench:router-recipient:${projectId}`;
  const [roleId, setRoleId] = useState(() => (task ? "" : readStoredDraft(recipientKey)));
  const [caret, setCaret] = useState(0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const [requestId, setRequestId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { resource, retry } = useRootRole(projectId, teamId);
  const trigger = !task && !dismissed ? detectTrigger(text, caret) : null;
  const mention = trigger?.kind === "role" ? trigger : null;
  const showPicker = !task && (pickerOpen || mention !== null);
  const needsRoles = Boolean(showPicker || roleId);
  const loadRoles = useCallback(
    (signal: AbortSignal) =>
      needsRoles
        ? productClient.projectChatRoles(projectId, "question", signal)
        : Promise.resolve([]),
    [projectId, needsRoles],
  );
  const { resource: roles } = useResource(loadRoles);
  const root = resource.status === "ready" ? resource.value : undefined;
  const choices = roles.status === "ready" ? roles.value : [];
  const recipient = roleId ? choices.find((role) => role.id === roleId) : root;
  const matched =
    mention === null
      ? choices
      : choices.filter((role) => role.name.toLowerCase().includes(mention.query.toLowerCase()));
  const selectRole = (id: string) => {
    const remainder = mention === null ? text : text.slice(0, mention.start) + text.slice(caret);
    setRoleId(id);
    storeStoredDraft(recipientKey, id);
    setText(remainder);
    storeStoredDraft(storageKey, remainder);
    setPickerOpen(false);
    setDismissed(true);
    setRequestId(undefined);
    setError(undefined);
    composer.current?.focus();
  };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !recipient || showPicker || !text.trim() || (task && startsReplan(text))) return;
    const pending = requestId ?? SecureRandom.uuidV4Unsafe();
    setRequestId(pending);
    setBusy(true);
    setError(undefined);
    try {
      await productClient.submitRoleChat(projectId, {
        kind: "question",
        requestId: pending,
        roleId: recipient.id,
        text: text.trim(),
        ...(task && { task }),
      });
      setText("");
      storeStoredDraft(storageKey, "");
      if (!task) {
        setRoleId("");
        storeStoredDraft(recipientKey, "");
      }
      setRequestId(undefined);
      onSent();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("发送失败，请重试。", "Could not send. Try again."),
      );
    } finally {
      setBusy(false);
    }
  }
  const label = recipient
    ? t("发给{role}", "Message to {role}", { role: recipient.name })
    : t("发给根节点", "Message to the root agent");
  return (
    <form
      className="product-card product-composer goal-thread-composer"
      aria-label={label}
      onSubmit={submit}
    >
      <ForeignDraftPrompt
        ownKey={storageKey}
        onMove={(draft) => {
          storeStoredDraft(storageKey, draft);
          setText(draft);
          setRequestId(undefined);
          setError(undefined);
        }}
      />
      {resource.status === "failed" && <ResourceMessage resource={resource} retry={retry} />}
      {root && (
        <p className="product-muted">
          {t("当前由{role}承接项目讨论。", "{role} receives this project's discussion.", {
            role: root.name,
          })}
        </p>
      )}
      <label className="product-composer-label">
        {label}
        <textarea
          ref={composer}
          required
          value={text}
          maxLength={100_000}
          disabled={busy}
          onChange={(event) => {
            setText(event.target.value);
            setCaret(event.target.selectionStart);
            setDismissed(false);
            storeStoredDraft(storageKey, event.target.value);
            setRequestId(undefined);
            setError(undefined);
          }}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          onKeyDown={(event) => {
            if (!showPicker || event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              setPickerOpen(false);
              setDismissed(true);
            }
            if (event.key === "ArrowDown") {
              event.preventDefault();
              event.currentTarget.closest("form")?.querySelector("select")?.focus();
            }
          }}
        />
      </label>
      {showPicker && (
        <select
          className="product-input"
          aria-label={t("AI 岗位", "AI role")}
          value=""
          onChange={(event) => selectRole(event.target.value)}
        >
          <option value="" disabled>
            {t("选择岗位", "Select role")}
          </option>
          {matched.map((role) => (
            <option key={role.id} value={role.id}>
              {role.name}
            </option>
          ))}
        </select>
      )}
      {task && startsReplan(text) && <FirstPlanReplanHint />}
      {error && (
        <p className="product-error" role="alert">
          {error}
        </p>
      )}
      {requestId && (
        <p role="status">
          {t(
            "发送结果尚未确认。重试沿用原内容、范围和请求编号。",
            "Sending is unconfirmed. Retrying reuses the original content, scope, and request ID.",
          )}
        </p>
      )}
      <footer>
        {!task && (
          <button
            type="button"
            className="product-button"
            disabled={busy}
            aria-expanded={showPicker}
            onClick={() => {
              if (showPicker) {
                setPickerOpen(false);
                setDismissed(true);
              } else setPickerOpen(true);
            }}
          >
            {t("@ AI 岗位", "@ AI role")}
          </button>
        )}
        {!task && roleId && (
          <button
            type="button"
            className="product-button"
            disabled={busy}
            onClick={() => selectRole("")}
          >
            {t("移除收件岗位", "Remove recipient")}
          </button>
        )}
        <button
          className="product-button product-primary"
          type="submit"
          disabled={busy || !recipient || showPicker}
        >
          {busy
            ? t("发送中…", "Sending…")
            : recipient
              ? t("发送给{role}", "Send to {role}", { role: recipient.name })
              : t("发送给根节点", "Send to the root agent")}
        </button>
      </footer>
    </form>
  );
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
  const router = useProjectRouterState(projectId);
  return (
    <ProjectChatContext.Provider value={chat}>
      <ProjectRouterContext.Provider value={router}>{children}</ProjectRouterContext.Provider>
    </ProjectChatContext.Provider>
  );
}

export function ProjectChat({
  project,
  task,
  taskTitle,
  onNewTask,
  newTaskDisabled,
  onNewTaskOpen,
  taskActions,
  stepScopes,
  routerComposer,
  children,
}: {
  project?: Project;
  task?: SubmitWorkbenchRoleChat["task"];
  /** Render the root Router composer alongside the task (draft editing on the goal route). */
  routerComposer?: boolean;
  taskTitle?: string;
  onNewTask?: () => void;
  /** Eligibility and the in-flight latch, shared with the toolbar's New task entry. */
  newTaskDisabled?: boolean;
  onNewTaskOpen?: boolean;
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
  const [projectScope, setProjectScope] = useState(false);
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
        <TaskRailCollapseButton />
        <h2>{t("项目群聊", "Project chat")}</h2>
        {taskTitle && (
          <span>{t("当前任务 · {task}", "Current task · {task}", { task: taskTitle })}</span>
        )}
        {taskActions}
        {stepScopes?.map((scope) => {
          const active =
            pinnedStep?.taskId === scope.taskId &&
            pinnedStep.stepId === scope.stepId &&
            pinnedStep.attempt === scope.attempt;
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
          <button
            type="button"
            className="product-button"
            aria-expanded={onNewTaskOpen}
            disabled={newTaskDisabled}
            onClick={onNewTask}
          >
            {t("新建任务", "New task")}
          </button>
        )}
        {!project && !task && (
          <button
            type="button"
            className="product-button"
            aria-expanded={roleComposerOpen}
            onClick={() => setRoleComposerOpen((open) => !open)}
          >
            {t("@ AI 岗位", "@ AI role")}
          </button>
        )}
        {project && task && (
          <button
            type="button"
            className="product-button"
            aria-pressed={projectScope}
            onClick={() => setProjectScope((open) => !open)}
          >
            {t("项目群聊", "Project chat")}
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
                  {message.step && message.taskId && (
                    <p className="product-muted">
                      {t("范围 {step}", "Scope {step}", {
                        step: `${message.step.id} · #${message.step.attempt}`,
                      })}{" "}
                      <a
                        href={routeHref({
                          page: "goal-task",
                          projectId: message.projectId,
                          taskId: message.taskId,
                          destination: {
                            section: "step",
                            stepId: message.step.id,
                            attempt: message.step.attempt,
                          },
                        })}
                      >
                        {t("打开步骤", "Open the step")}
                      </a>
                    </p>
                  )}
                  {!message.taskId && (
                    <p className="product-muted">
                      {t("范围", "Scope")}{" "}
                      <a href={routeHref({ page: "project", projectId: message.projectId })}>
                        {t("项目群聊", "Project chat")}
                      </a>
                    </p>
                  )}
                  {message.kind === "role_question" && !answered.has(message.id) && (
                    <p role="status">{t("正在回答…", "Answering…")}</p>
                  )}
                  {message.kind === "role_failed" && <p>{t("回答失败", "Answer failed")}</p>}
                  {message.kind === "role_feedback" && <p>{t("已保存反馈", "Feedback saved")}</p>}
                  {message.kind === "review" && <p>{t("已请求评审", "Review requested")}</p>}
                  {message.kind === "blocked" && <p>{t("任务受阻", "Task blocked")}</p>}
                  {message.kind === "workbench" &&
                    project &&
                    "action" in message &&
                    message.action?.kind === "preview" && (
                      <PreviewCardActions
                        projectId={message.projectId}
                        teamId={project.teamId}
                        taskId={message.taskId}
                        replyTo={message.id}
                        onSent={refresh}
                      />
                    )}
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
                  {"action" in message && message.action?.kind === "new_task" && onNewTask && (
                    <footer>
                      <p className="product-muted">
                        {t(
                          "如需开始这项工作，请点「新建任务」建立草稿。",
                          "To start this work, create a draft with New task.",
                        )}
                      </p>
                      <button
                        type="button"
                        className="product-button product-primary"
                        disabled={newTaskDisabled}
                        onClick={onNewTask}
                      >
                        {t("新建任务", "New task")}
                      </button>
                    </footer>
                  )}
                  {"action" in message &&
                    message.action?.kind === "suggestions" &&
                    message.action.items && (
                      <SuggestionCard messageId={message.id} items={message.action.items} />
                    )}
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
      {!project && !task && roleComposerOpen && (
        <RoleChatComposer
          key={`role:${task?.taskId ?? projectId}`}
          projectId={projectId}
          task={task}
          onSent={refresh}
        />
      )}
      {projectScope ? null : children}
      {project && (projectScope || !task || routerComposer) && (
        <RouterOrdinaryComposer
          key={`router:${projectScope ? project.id : (task?.taskId ?? project.id)}`}
          projectId={project.id}
          teamId={project.teamId}
          {...(!projectScope && task && { task })}
          onSent={refresh}
        />
      )}
    </div>
  );
}

export function useRefreshProjectChat() {
  return useContext(ProjectChatContext)!.refresh;
}
