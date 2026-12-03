import { taskDisplayTitle, taskHint } from "../tasks/taskIdentity";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { ProjectBreadcrumb, ResourceMessage } from "../product-shell/ProductShell";
import { useCopy } from "../i18n/LanguageProvider";
import { DeleteButton } from "./DeleteButton";
import { productClient } from "./productClient";
import type { ProductMounts, ProjectTask } from "./productMounts";
import { routeHref, type TaskDestination } from "./productRoutes";
import { useResource } from "./useResource";
import { ProjectChat } from "./ProjectChat";
import { TaskDestinationSection } from "./TaskDestinationSection";
import { rootStatus } from "./RootGoalContent";
import { rootGoalClient } from "./rootGoalClient";
import { projectTaskRoute, useProjectTasks } from "./useProjectTasks";

import { TaskExecutionSetup } from "./TaskExecutionSetup";

export function ProjectTaskStatus({ task }: { task: ProjectTask }) {
  const t = useCopy();
  const label =
    task.statusLabel === "已完成"
      ? t("已完成", "Completed")
      : task.statusLabel === "待评审"
        ? t("待评审", "Awaiting review")
        : task.statusLabel === "待保存正式结果"
          ? t("待保存正式结果", "Waiting to save formal results")
          : task.statusLabel === "待规划"
            ? t("待规划", "Waiting for planning")
            : rootStatus(task.status, t, task.statusLabel);
  return (
    <span
      className={
        task.status === "failed"
          ? "product-badge product-task-status border-(--product-error)! bg-(--product-error-surface)! text-(--product-error)!"
          : "product-badge product-task-status"
      }
      data-status={task.status}
      data-review={task.hasOpenReview || undefined}
    >
      {label}
    </span>
  );
}

export function ProjectDetail({
  projectId,
  mounts,
  onOrganization,
  onSettings,
  focusTasks,
  focusAssistant,
  focusTaskId,
  refresh,
}: {
  projectId: string;
  focusTasks?: boolean;
  focusAssistant?: boolean;
  focusTaskId?: string | undefined;
  refresh: number;
  mounts: ProductMounts;
  onOrganization: (teamId: string) => void;
  onSettings: () => void;
}) {
  const t = useCopy();
  const load = useCallback(
    async (signal: AbortSignal) => {
      const [project, teams] = await Promise.all([
        productClient.project(projectId, signal),
        productClient.teams(signal),
      ]);
      return { project, team: teams.teams.find((candidate) => candidate.id === project.teamId) };
    },
    [projectId],
  );
  const { resource, retry } = useResource(load, refresh);
  const activity = useProjectTasks(projectId, mounts.loadProjectActivity);
  const [reviewsOnly, setReviewsOnly] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  // One latch shared by every New task entry: a second click while a draft is
  // being created must not mint another one, and it reopens once that settles.
  const createPending = useRef(false);
  async function createDraft() {
    if (createPending.current) return;
    createPending.current = true;
    setCreating(true);
    setCreateError("");
    try {
      const taskId = await rootGoalClient.createDraft(projectId, SecureRandom.uuidV4Unsafe());
      window.location.hash = routeHref({ page: "goal-task", projectId, taskId });
    } catch (cause) {
      setCreateError(
        cause instanceof Error
          ? cause.message
          : t("无法创建任务草稿，请重试。", "Could not create the task draft. Try again."),
      );
    } finally {
      createPending.current = false;
      setCreating(false);
    }
  }
  const taskSection = useRef<HTMLElement>(null);
  const taskToFocus = useRef<HTMLAnchorElement>(null);
  const pendingList = useRef<HTMLUListElement>(null);
  const ready = resource.status === "ready" && activity.resource.status === "ready";
  useLayoutEffect(() => {
    if (focusTasks && ready) ((focusTaskId && taskToFocus.current) || taskSection.current)?.focus();
  }, [focusTasks, focusTaskId, ready]);
  useLayoutEffect(() => {
    if (reviewsOnly) pendingList.current?.focus();
  }, [reviewsOnly]);
  const tasks = activity.resource.status === "ready" ? activity.resource.value.tasks : [];
  const canCreateTask =
    !creating && resource.status === "ready" && Boolean(resource.value.project.teamId);
  const pending = tasks.flatMap((task) => [
    ...(task.pendingReviews ?? []).map((review) => ({
      task,
      kind: "review" as const,
      ...review,
    })),
    ...(task.clarifications ?? []).map(({ stepId, attempt }) => ({
      task,
      kind: "clarification" as const,
      stepId,
      attempt,
    })),
  ]);
  const blockers = tasks.filter((task) => task.teamBlocked);
  const pendingDestination = ({
    kind,
    stepId,
    attempt,
  }: {
    kind: "review" | "clarification";
    stepId: string;
    attempt: number;
  }): TaskDestination =>
    kind === "review"
      ? { section: "review", stepId, attempt }
      : { section: "step", stepId, attempt };
  function taskLink(task: ProjectTask, destination?: TaskDestination) {
    return routeHref({
      ...projectTaskRoute(projectId, task),
      ...(destination ? { destination } : {}),
    });
  }
  return (
    <main className="product-workspace product-project-detail">
      <ResourceMessage resource={resource} retry={retry} />
      {resource.status === "ready" && (
        <>
          <ProjectBreadcrumb>
            {resource.value.team ? (
              <>
                {resource.value.team.name}
                <span className="product-muted"> / {resource.value.project.name}</span>
              </>
            ) : (
              resource.value.project.name
            )}
          </ProjectBreadcrumb>
          <div className="product-title-row">
            <div>
              <div className="product-project-title">
                <h1>{resource.value.project.name}</h1>
                <span className="product-muted">{t("项目", "Project")}</span>
              </div>
              <p className="product-muted">
                {t("团队 · {team}", "Team · {team}", {
                  team: resource.value.team?.name ?? t("尚未选择团队", "No team selected"),
                })}
              </p>
            </div>
            <div className="product-actions">
              {resource.value.project.teamId && (
                <button
                  className="product-button"
                  onClick={() => onOrganization(resource.value.project.teamId!)}
                >
                  {t("组织架构", "Organization")}
                </button>
              )}
              <button className="product-button" onClick={onSettings}>
                {t("项目设置", "Project settings")}
              </button>
            </div>
          </div>
          <TaskExecutionSetup />
          <div className="product-detail-grid">
            <section
              ref={taskSection}
              tabIndex={-1}
              className="product-card product-project-task-card"
              aria-label={t("项目任务", "Project tasks")}
            >
              <div className="product-title-row product-project-task-heading">
                <div className="product-project-task-label">
                  <h2>{t("项目任务", "Project tasks")}</h2>
                  {activity.resource.status === "ready" ? (
                    <button
                      type="button"
                      className="product-badge product-project-task-count"
                      onClick={() => {
                        setReviewsOnly(false);
                        taskSection.current?.focus();
                      }}
                    >
                      {t("{count} 个任务", "Tasks: {count}", { count: tasks.length })}
                    </button>
                  ) : (
                    <span className="product-muted">
                      {t("任务数量暂不可用", "Task counts are unavailable")}
                    </span>
                  )}
                </div>
                <div className="product-project-task-actions">
                  {activity.resource.status === "ready" &&
                    (pending.length === 1 ? (
                      <a
                        className="product-pending"
                        href={taskLink(pending[0]!.task, pendingDestination(pending[0]!))}
                      >
                        {t("待我处理 · {count} 条", "Needs my attention · {count}", { count: 1 })}
                      </a>
                    ) : (
                      <button
                        type="button"
                        className="product-pending"
                        disabled={!pending.length && !reviewsOnly}
                        aria-pressed={reviewsOnly}
                        onClick={() => setReviewsOnly(!reviewsOnly)}
                      >
                        {reviewsOnly
                          ? t("显示全部任务", "Show all tasks")
                          : t("待我处理 · {count} 条", "Needs my attention · {count}", {
                              count: pending.length,
                            })}
                      </button>
                    ))}
                  <button
                    type="button"
                    className="product-button product-project-new-task"
                    disabled={!canCreateTask}
                    onClick={() => void createDraft()}
                  >
                    {t("新建任务", "New task")}
                  </button>
                </div>
              </div>
              {createError && <p role="alert">{createError}</p>}
              <ResourceMessage resource={activity.resource} retry={activity.retry} />
              {blockers.length > 0 && (
                <section aria-label={t("团队阻塞", "Team blockers")}>
                  <h3>{t("团队阻塞 · 可由团队重试", "Team blockers · retryable by the team")}</h3>
                  <ul className="product-task-list">
                    {blockers.map((task) => (
                      <li key={`${task.kind}:${task.id}:blocked`}>
                        <a {...taskHint(task.id)} href={taskLink(task)}>
                          {taskDisplayTitle(task.title, task.id, t("任务", "Task"))}
                        </a>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {activity.resource.status === "ready" && reviewsOnly && (
                <ul
                  ref={pendingList}
                  tabIndex={-1}
                  className="product-task-list"
                  aria-label={t("待我处理 · {count} 条", "Needs my attention · {count}", {
                    count: pending.length,
                  })}
                >
                  {pending.map(({ task, kind, stepId, attempt }) => (
                    <li key={JSON.stringify([task.kind, task.id, kind, stepId, attempt])}>
                      <a
                        {...taskHint(task.id)}
                        href={taskLink(task, pendingDestination({ kind, stepId, attempt }))}
                      >
                        {taskDisplayTitle(task.title, task.id, t("任务", "Task"))} · {stepId} ·{" "}
                        {kind === "review"
                          ? t("尝试 {attempt}", "Attempt {attempt}", { attempt })
                          : t("待补充", "Needs your input")}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
              {activity.resource.status === "ready" && !reviewsOnly && tasks.length > 0 && (
                <ul className="product-task-list product-project-tasks">
                  {tasks.map((task) => {
                    const taskHref = taskLink(task);
                    const title = taskDisplayTitle(task.title, task.id, t("任务", "Task"));
                    const review =
                      task.pendingReviews?.length === 1 ? task.pendingReviews[0] : undefined;
                    const reviewDestination = task.hasOpenReview
                      ? taskLink(task, { section: "review", ...review })
                      : undefined;
                    return (
                      <li key={`${task.kind}:${task.id}`}>
                        <div className="product-title-row">
                          <a
                            {...taskHint(task.id)}
                            className="product-project-task-link"
                            ref={task.id === focusTaskId ? taskToFocus : undefined}
                            href={taskHref}
                          >
                            <span>{title}</span> <ProjectTaskStatus task={task} />
                          </a>
                          <a
                            className="product-task-action"
                            data-review={task.hasOpenReview || undefined}
                            href={reviewDestination ?? taskLink(task, { section: "results" })}
                          >
                            {reviewDestination
                              ? t("处理评审", "Open review")
                              : t("查看结果", "View results")}
                            <span aria-hidden="true">→</span>
                          </a>
                        </div>
                        <div className="product-task-meta">
                          <span className="product-task-provenance">
                            {task.kind === "goal"
                              ? t("项目目标", "Project goal")
                              : t("手动派发", "Manual dispatch")}
                            {" · "}
                            {task.status === "draft" || task.status === "awaiting_start"
                              ? task.plan
                                ? t(
                                    "拆分预览待确认 · {count} 步",
                                    "Split preview awaiting confirmation · {count} steps",
                                    {
                                      count: task.plan.stepCount,
                                    },
                                  )
                                : t("草稿", "Draft")
                              : task.plan
                                ? t(
                                    "已锁定执行计划 · {count} 步",
                                    "Execution plan locked · {count} steps",
                                    { count: task.plan.stepCount },
                                  )
                                : t("待规划", "Waiting for planning")}
                          </span>
                          <DeleteButton
                            kind="task"
                            name={title}
                            remove={() => productClient.deleteTask(projectId, task.kind, task.id)}
                            onDeleted={() => {
                              activity.retry();
                              taskSection.current?.focus({ preventScroll: true });
                            }}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
              {activity.resource.status === "ready" &&
                activity.resource.value.tasks.length === 0 && (
                  <div className="product-list-empty">
                    <p className="product-muted">{t("暂无项目任务。", "No project tasks yet.")}</p>
                  </div>
                )}
            </section>
            <TaskDestinationSection
              active={focusAssistant === true}
              className="product-project-chat min-w-0"
              label={t("项目群聊", "Project chat")}
            >
              <ProjectChat
                project={resource.value.project}
                onNewTask={() => void createDraft()}
                newTaskDisabled={!canCreateTask}
              />
            </TaskDestinationSection>
          </div>
        </>
      )}
    </main>
  );
}
