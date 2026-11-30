import { taskDisplayTitle, taskHint } from "../tasks/taskIdentity";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";

import { ProjectBreadcrumb, ResourceMessage } from "../product-shell/ProductShell";
import { useCopy } from "../i18n/LanguageProvider";
import { createWorkbenchFilesClient } from "../files/filesClient";
import { createMaterialsDraftController } from "../files/materialsDraftController";
import { productClient } from "./productClient";
import type { ProductMounts, ProjectTask, WorkflowLink } from "./productMounts";
import { routeHref, type TaskDestination } from "./productRoutes";
import { useResource } from "./useResource";
import { RootGoalComposer } from "./RootGoalComposer";
import { rootStatus } from "./RootGoalContent";
import { projectTaskRoute, useProjectTasks } from "./useProjectTasks";

import { useWorkbenchIdentity } from "../WorkbenchSession";
import { hasPendingFirstDispatch } from "./pendingDispatch";
import { createPendingWorkflowStore } from "./workflowReplay";
import { WorkflowRuntimeSetup } from "./WorkflowRuntimeSetup";

function focusWorkflow(node: HTMLElement | null) {
  node?.focus();
}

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
      className="product-badge product-task-status"
      data-status={task.status}
      data-review={task.hasOpenReview || undefined}
    >
      {label}
    </span>
  );
}

export function ProjectDetail({
  projectId,
  workflowSelection,
  mounts,
  onOrganization,
  onSettings,
  focusTasks,
  focusTaskId,
  refresh,
}: {
  projectId: string;
  workflowSelection?: WorkflowLink;
  focusTasks?: boolean;
  focusTaskId?: string | undefined;
  refresh: number;
  mounts: ProductMounts;
  onOrganization: (teamId: string) => void;
  onSettings: () => void;
}) {
  const t = useCopy();
  const identity = useWorkbenchIdentity();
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
  const taskSection = useRef<HTMLElement>(null);
  const taskToFocus = useRef<HTMLAnchorElement>(null);
  const workflowSection = useRef<HTMLElement>(null);
  const workflows = activity.resource.status === "ready" ? activity.resource.value.workflows : [];
  const selected =
    workflowSelection &&
    (workflows.find(
      (entry) => entry.id === workflowSelection.id && entry.version === workflowSelection.version,
    ) ??
      workflows.findLast((entry) => entry.id === workflowSelection.id));
  const [revision, setRevision] = useState<{ busy: boolean; error?: string }>({ busy: false });
  async function revise(workflow: WorkflowLink) {
    if (revision.busy || !mounts.reviseWorkflow) return;
    const startUrl = window.location.href;
    setRevision({ busy: true });
    try {
      await mounts.reviseWorkflow(projectId, workflow, t);
      if (window.location.href === startUrl)
        window.location.hash = routeHref({
          page: "workflow",
          projectId,
          workflowId: workflow.id,
          version: "draft",
        });
      setRevision({ busy: false });
    } catch (cause) {
      setRevision({
        busy: false,
        error:
          cause instanceof Error
            ? cause.message
            : t("无法开始修订，请重试。", "Could not start a revision. Try again."),
      });
    }
  }
  const pendingList = useRef<HTMLUListElement>(null);
  const ready = resource.status === "ready" && activity.resource.status === "ready";
  useLayoutEffect(() => {
    if (focusTasks && ready) ((focusTaskId && taskToFocus.current) || taskSection.current)?.focus();
  }, [focusTasks, focusTaskId, ready]);
  useLayoutEffect(() => {
    if (reviewsOnly) pendingList.current?.focus();
  }, [reviewsOnly]);
  const tasks = activity.resource.status === "ready" ? activity.resource.value.tasks : [];
  const pending = tasks.flatMap((task) =>
    (task.pendingReviews ?? []).map((review) => ({ task, ...review })),
  );
  const tasksByVersion = new Map<string, ProjectTask[]>();
  for (const task of tasks) {
    if (!task.workflow) continue;
    const key = JSON.stringify([task.workflow.id, task.workflow.version]);
    const calls = tasksByVersion.get(key) ?? [];
    calls.push(task);
    tasksByVersion.set(key, calls);
  }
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
          <WorkflowRuntimeSetup />
          <div className="product-counts">
            {activity.resource.status === "ready" ? (
              <>
                <button
                  type="button"
                  className="product-badge"
                  onClick={() => {
                    setReviewsOnly(false);
                    taskSection.current?.focus();
                  }}
                >
                  {t("{count} 个任务", "Tasks: {count}", { count: tasks.length })}
                </button>
                <button
                  type="button"
                  className="product-badge"
                  onClick={() => workflowSection.current?.focus()}
                >
                  {t("{count} 个任务工作流", "Workflows: {count}", {
                    count: new Set(activity.resource.value.workflows.map((workflow) => workflow.id))
                      .size,
                  })}
                </button>
              </>
            ) : (
              <span className="product-muted">
                {t("任务与工作流数量暂不可用", "Task and workflow counts are unavailable")}
              </span>
            )}
          </div>
          <section className="product-detail-grid">
            <RootGoalComposer project={resource.value.project} />
            <section
              ref={taskSection}
              tabIndex={-1}
              className="product-card product-project-task-card"
              aria-label={t("项目任务", "Project tasks")}
            >
              <div className="product-title-row">
                <h2>{t("项目任务", "Project tasks")}</h2>
                {activity.resource.status === "ready" &&
                  (pending.length === 1 ? (
                    <a
                      className="product-pending"
                      href={taskLink(pending[0]!.task, {
                        section: "review",
                        stepId: pending[0]!.stepId,
                        attempt: pending[0]!.attempt,
                      })}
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
              </div>
              <ResourceMessage resource={activity.resource} retry={activity.retry} />
              {activity.resource.status === "ready" && reviewsOnly && (
                <ul
                  ref={pendingList}
                  tabIndex={-1}
                  className="product-task-list"
                  aria-label={t("待我处理 · {count} 条", "Needs my attention · {count}", {
                    count: pending.length,
                  })}
                >
                  {pending.map(({ task, stepId, attempt }) => (
                    <li key={JSON.stringify([task.kind, task.id, stepId, attempt])}>
                      <a
                        {...taskHint(task.id)}
                        href={taskLink(task, { section: "review", stepId, attempt })}
                      >
                        {taskDisplayTitle(task.title, task.id, t("任务", "Task"))} · {stepId} ·{" "}
                        {t("尝试 {attempt}", "Attempt {attempt}", { attempt })}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
              {activity.resource.status === "ready" && !reviewsOnly && tasks.length > 0 && (
                <ul className="product-task-list product-project-tasks">
                  {tasks.map((task) => {
                    const taskHref = taskLink(task);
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
                            <span>{taskDisplayTitle(task.title, task.id, t("任务", "Task"))}</span>{" "}
                            <ProjectTaskStatus task={task} />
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
                        {task.workflow ? (
                          <a
                            className="product-task-workflow"
                            href={routeHref({
                              page: "workflow",
                              projectId,
                              workflowId: task.workflow.id,
                              version: task.workflow.version,
                            })}
                          >
                            {t(
                              "调用工作流 · {workflow} {version}",
                              "Uses workflow · {workflow} {version}",
                              {
                                workflow: task.workflow.name,
                                version: `v${task.workflow.version}`,
                              },
                            )}
                          </a>
                        ) : (
                          <span className="product-task-workflow">
                            {task.kind === "goal"
                              ? t("项目目标", "Project goal")
                              : t("手动派发", "Manual dispatch")}
                            {" · "}
                            {task.plan
                              ? t(
                                  "已锁定执行计划 · {count} 步",
                                  "Execution plan locked · {count} steps",
                                  {
                                    count: task.plan.stepCount,
                                  },
                                )
                              : t("待规划", "Waiting for planning")}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {activity.resource.status === "ready" &&
                activity.resource.value.tasks.length === 0 && (
                  <div className="product-list-empty">
                    <p className="product-muted">{t("暂无项目任务。", "No project tasks yet.")}</p>
                    {resource.value.project.teamId ? (
                      <a
                        className="product-button"
                        href={routeHref({ page: "assistant", projectId })}
                      >
                        {t("描述要做的事", "Describe what to do")}
                      </a>
                    ) : (
                      <button className="product-button" onClick={onSettings}>
                        {t("项目设置", "Project settings")}
                      </button>
                    )}
                  </div>
                )}
            </section>
          </section>
          <section
            ref={workflowSection}
            tabIndex={-1}
            className="product-workflows"
            aria-label={t("任务工作流", "Task workflows")}
          >
            <div className="product-title-row">
              <h2>{t("任务工作流", "Task workflows")}</h2>
              <a className="product-button" href={routeHref({ page: "new-workflow", projectId })}>
                {t("新建任务工作流", "New task workflow")}
              </a>
            </div>
            {activity.resource.status === "loading" && (
              <p role="status" className="product-muted">
                {t("加载中…", "Loading…")}
              </p>
            )}
            {activity.resource.status === "failed" && (
              <p className="product-muted">
                {t(
                  "工作流列表不可用，可在项目任务区域重试。",
                  "Workflows are unavailable. Retry from Project tasks.",
                )}
              </p>
            )}
            {revision.error && (
              <p className="product-error" role="alert">
                {revision.error}
              </p>
            )}
            {activity.resource.status === "ready" && (
              <div className="product-workflow-grid">
                {activity.resource.value.workflows.map((workflow) => {
                  const calls =
                    tasksByVersion.get(JSON.stringify([workflow.id, workflow.version])) ?? [];
                  return (
                    <article
                      key={`${workflow.id}:${workflow.version}`}
                      className="product-card"
                      ref={workflow === selected ? focusWorkflow : undefined}
                      tabIndex={workflow === selected ? -1 : undefined}
                      aria-current={workflow === selected ? "true" : undefined}
                    >
                      <div className="product-title-row">
                        <h3>{workflow.name}</h3>
                        <span
                          className={`product-badge ${workflow.state === "confirmed" ? "product-confirmed" : ""}`}
                        >
                          {workflow.state === "confirmed"
                            ? t("已确认 · {version}", "Confirmed · {version}", {
                                version: `v${workflow.version}`,
                              })
                            : t("草稿", "Draft")}
                        </span>
                        <p className="product-muted product-project-workflow-description">
                          {workflow.description}
                        </p>
                      </div>
                      <div className="product-actions">
                        <a
                          className="product-button"
                          href={routeHref({
                            page: "workflow",
                            projectId,
                            workflowId: workflow.id,
                            version: workflow.version,
                          })}
                        >
                          {workflow.state === "confirmed"
                            ? t("查看流程", "View workflow")
                            : t("继续编辑", "Continue editing")}
                        </a>
                        {workflow.state === "confirmed" && mounts.reviseWorkflow && (
                          <button
                            type="button"
                            className="product-button"
                            disabled={revision.busy}
                            onClick={() => void revise(workflow)}
                          >
                            {t("编辑流程", "Edit workflow")}
                          </button>
                        )}
                        {workflow.state === "confirmed" && (
                          <a
                            className="product-button product-primary"
                            href={routeHref({
                              page: "dispatch",
                              projectId,
                              workflowId: workflow.id,
                              version: hasPendingFirstDispatch(identity, projectId, workflow.id)
                                ? "draft"
                                : workflow.version,
                            })}
                          >
                            {t("用此流程派发", "Dispatch using this workflow")}
                          </a>
                        )}
                      </div>
                      {calls.length > 0 && (
                        <div className="product-workflow-tasks">
                          <small>
                            {t(
                              "调用此流程 · {count} 个任务",
                              "Uses this workflow · {count} tasks",
                              { count: calls.length },
                            )}
                          </small>
                          {calls.map((task) => (
                            <a key={task.id} {...taskHint(task.id)} href={taskLink(task)}>
                              {taskDisplayTitle(task.title, task.id, t("任务", "Task"))}
                            </a>
                          ))}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
            {activity.resource.status === "ready" &&
              activity.resource.value.workflows.length === 0 && (
                <p className="product-muted product-list-empty">
                  {t(
                    "暂无任务工作流。描述工作内容，创建第一个草稿。",
                    "No task workflows yet. Describe the work to create the first draft.",
                  )}
                </p>
              )}
          </section>
        </>
      )}
    </main>
  );
}

const pendingCompositions = createPendingWorkflowStore(
  Schema.decodeUnknownSync(
    Schema.Struct({
      submissionKey: Schema.NonEmptyString,
      prompt: Schema.NonEmptyString,
      materials: Schema.Array(Schema.Struct({ id: Schema.String, fileName: Schema.String })),
    }),
  ),
);

export function WorkflowComposer({
  projectId,
  projectName,
  composerKey,
  durable,
  mounts,
}: {
  projectId: string;
  projectName: string;
  composerKey: string;
  durable: boolean;
  mounts: ProductMounts;
}) {
  const t = useCopy();
  const [original] = useState(() => pendingCompositions.read(composerKey, durable));
  const [materials] = useState(() =>
    createMaterialsDraftController({
      staged:
        original?.materials.map(({ id, fileName }) => ({ materialId: id, name: fileName })) ?? [],
    }),
  );
  const [files] = useState(() => createWorkbenchFilesClient(projectId));
  const { items: attachments, lastError: materialError } = useSyncExternalStore(
    materials.subscribe,
    materials.getState,
  );
  const running = useRef(false);
  const abandoned = useRef(false);
  const submission = useRef(original);
  const [prompt, setPrompt] = useState(original?.prompt ?? "");
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(Boolean(original));
  const [error, setError] = useState<string>();
  const [fileErrors, setFileErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const removing = attachments.some((item) => item.status === "removing");
  useEffect(() => {
    abandoned.current = false;
    return () => {
      abandoned.current = true;
      if (!submission.current) void materials.releaseUploaded(files.remove);
    };
  }, [files, materials]);
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (running.current || removing) return;
    if (!mounts.createWorkflow || !prompt.trim()) {
      setError(
        mounts.createWorkflow
          ? t("请先描述希望完成的工作。", "Describe the work first.")
          : t("工作流创建服务尚未接入。", "Workflow creation is not available yet."),
      );
      return;
    }
    running.current = true;
    setBusy(true);
    setError(undefined);
    setFileErrors(new Map());
    const replaying = submission.current !== undefined;
    const clearSubmission = (key: string) => {
      if (pendingCompositions.read(composerKey, durable)?.submissionKey === key)
        pendingCompositions.write(composerKey, undefined, durable);
    };
    try {
      await materials.upload(files.upload);
      if (abandoned.current) return;
      const items = materials.getState().items;
      if (items.some((item) => item.status !== "uploaded" || !item.materialId)) return;
      submission.current ??= {
        submissionKey: SecureRandom.uuidV4Unsafe(),
        prompt: prompt.trim(),
        materials: items.flatMap(({ materialId, name }) =>
          materialId ? [{ id: materialId, fileName: name }] : [],
        ),
      };
      const attempt = submission.current;
      pendingCompositions.write(composerKey, attempt, durable);
      setLocked(true);
      const result = await mounts.createWorkflow({ projectId, ...attempt });
      clearSubmission(attempt.submissionKey);
      if (!result.ok) {
        submission.current = undefined;
        if (abandoned.current) {
          void materials.releaseUploaded(files.remove);
          return;
        }
        setLocked(false);
        const perFile = new Map<string, string>();
        const general = [];
        for (const problem of result.problems) {
          if (problem.target?.kind === "material" && problem.target.id) {
            perFile.set(problem.target.id, problem.message);
          } else {
            general.push(problem.message);
          }
        }
        setFileErrors(perFile);
        setError(general.join("\n") || undefined);
        return;
      }
      if (!abandoned.current)
        window.location.hash = routeHref({
          page: "workflow",
          projectId,
          workflowId: result.value.id,
          version: result.value.version,
        });
    } catch (cause) {
      const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
      if (
        submission.current &&
        (code === "invalid_request" ||
          code === "workflow.notFound" ||
          code === "workflow.submission.conflict" ||
          (!replaying && (code === "scope_required" || code === "unauthenticated")))
      ) {
        clearSubmission(submission.current.submissionKey);
        submission.current = undefined;
        if (!abandoned.current) setLocked(false);
      }
      if (!abandoned.current)
        setError(
          cause instanceof Error
            ? cause.message
            : t("无法创建草稿，请重试。", "Could not create the draft. Try again."),
        );
    } finally {
      running.current = false;
      if (!abandoned.current) setBusy(false);
    }
  }
  return (
    <form className="product-card product-composer" onSubmit={create}>
      <div className="product-title-row">
        <h2>{t("新建任务工作流", "New task workflow")}</h2>
        <a className="product-badge" href={routeHref({ page: "assistant", projectId })}>
          {t("项目助手 · {project}", "Project assistant · {project}", { project: projectName })}
        </a>
      </div>
      <label className="product-composer-label">
        <span className="product-sr-only">{t("工作内容", "Work description")}</span>
        <textarea
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          disabled={busy || locked}
          placeholder={t(
            "描述你希望完成的工作，以及需要团队协作的方式。",
            "Describe the work and how the team should collaborate.",
          )}
        />
      </label>
      {attachments.length > 0 && (
        <>
          <small className="product-muted" role="status">
            {t("已选 {count} 份文件", "Files selected: {count}", {
              count: attachments.filter((item) => !item.replaces).length,
            })}
          </small>
          <ul className="product-attachments">
            {attachments.map((item) => {
              const disabled =
                busy ||
                locked ||
                item.status === "removing" ||
                attachments.some((candidate) => candidate.replaces === item.localId);
              const message =
                item.error ?? (item.materialId ? fileErrors.get(item.materialId) : undefined);
              return (
                <li key={item.localId}>
                  <span>{item.name}</span>
                  {message && (
                    <span className="product-error" role="alert">
                      {message}
                    </span>
                  )}
                  {item.status === "error" && (
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => materials.retry(item.localId)}
                    >
                      {t("重试上传", "Retry upload")}
                    </button>
                  )}
                  <label className="product-attachment-control product-attachment-replace">
                    {t("替换", "Replace")}
                    <input
                      type="file"
                      aria-label={t("替换 {file}", "Replace {file}", { file: item.name })}
                      disabled={disabled}
                      onChange={(event) => {
                        const file = event.currentTarget.files?.[0];
                        event.currentTarget.value = "";
                        if (file) materials.replace(item.localId, file);
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={t("移除附件 {file}", "Remove attachment {file}", {
                      file: item.name,
                    })}
                    onClick={() => void materials.removeUploaded(item.localId, files.remove)}
                  >
                    ×
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {materialError && !attachments.some((item) => item.error === materialError) && (
        <p className="product-error" role="alert">
          {materialError}
        </p>
      )}
      {error && (
        <p className="product-error" role="alert">
          {error}
        </p>
      )}
      {locked && !busy && (
        <p role="status">
          {t(
            "草稿创建结果尚未确认。请重试同一次创建。",
            "Draft creation is unconfirmed. Retry the same submission.",
          )}
        </p>
      )}
      <footer className="product-title-row">
        <label className="product-attachment-control">
          {t("♧ 添加附件", "♧ Add attachments")}
          <input
            aria-label={t("添加附件", "Add attachments")}
            type="file"
            multiple
            disabled={busy || locked}
            onChange={(event) => {
              materials.addFiles(Array.from(event.currentTarget.files ?? []));
              event.currentTarget.value = "";
            }}
          />
        </label>
        <button
          type="submit"
          className="product-button product-primary"
          disabled={busy || removing}
        >
          {busy ? t("创建中…", "Creating…") : t("创建工作流草稿 →", "Create workflow draft →")}
        </button>
      </footer>
    </form>
  );
}
