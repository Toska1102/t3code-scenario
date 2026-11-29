import * as SecureRandom from "effect/crypto/SecureRandom";
import { useCallback, useRef, useState, type FormEvent } from "react";

import { ProjectBreadcrumb, ResourceMessage } from "../product-shell/ProductShell";
import { productClient } from "./productClient";
import type { ProductMounts } from "./productMounts";
import { routeHref } from "./productRoutes";
import { useResource } from "./useResource";
import { RootGoalComposer } from "./RootGoalComposer";

import { WorkflowRuntimeSetup } from "./WorkflowRuntimeSetup";

export function ProjectDetail({
  projectId,
  mounts,
  onOrganization,
  onSettings,
}: {
  projectId: string;
  mounts: ProductMounts;
  onOrganization: (teamId: string) => void;
  onSettings: () => void;
}) {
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
  const { resource, retry } = useResource(load);
  const loadActivity = useCallback(
    async (signal: AbortSignal) => {
      return (mounts.loadProjectActivity ?? productClient.projectActivity)(projectId, signal);
    },
    [projectId, mounts.loadProjectActivity],
  );
  const activity = useResource(loadActivity);
  const [reviewsOnly, setReviewsOnly] = useState(false);
  const taskSection = useRef<HTMLElement>(null);
  const workflowSection = useRef<HTMLElement>(null);
  const tasks = activity.resource.status === "ready" ? activity.resource.value.tasks : [];
  const pending = tasks.filter((task) => task.needsReview);
  function taskLink(task: (typeof tasks)[number]) {
    return routeHref({
      page: task.kind === "goal" ? "goal-task" : "task",
      projectId,
      taskId: task.id,
    });
  }
  return (
    <main className="product-workspace product-project-detail">
      <ResourceMessage resource={resource} retry={retry} />
      {resource.status === "ready" && (
        <>
          <ProjectBreadcrumb>
            {resource.value.team ? `${resource.value.team.name} / ` : ""}
            {resource.value.project.name}
          </ProjectBreadcrumb>
          <div className="product-title-row">
            <div>
              <div className="product-project-title">
                <h1>{resource.value.project.name}</h1>
                <span className="product-muted">项目</span>
              </div>
              <p className="product-muted">团队 · {resource.value.team?.name ?? "尚未选择团队"}</p>
            </div>
            <div className="product-actions">
              {resource.value.project.teamId && (
                <button
                  className="product-button"
                  onClick={() => onOrganization(resource.value.project.teamId!)}
                >
                  组织架构
                </button>
              )}
              <button className="product-button" onClick={onSettings}>
                项目设置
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
                  {tasks.length} 个任务
                </button>
                <button
                  type="button"
                  className="product-badge"
                  onClick={() => workflowSection.current?.focus()}
                >
                  {new Set(activity.resource.value.workflows.map((workflow) => workflow.id)).size}{" "}
                  个任务工作流
                </button>
              </>
            ) : (
              <span className="product-muted">任务与工作流数量暂不可用</span>
            )}
          </div>
          <section className="product-detail-grid">
            <RootGoalComposer project={resource.value.project} />
            <section ref={taskSection} tabIndex={-1} className="product-card" aria-label="项目任务">
              <div className="product-title-row">
                <h2>项目任务</h2>
                {activity.resource.status === "ready" &&
                  (pending.length === 1 ? (
                    <a className="product-pending" href={taskLink(pending[0]!)}>
                      待我处理 · 1 条
                    </a>
                  ) : (
                    <button
                      type="button"
                      className="product-pending"
                      disabled={!pending.length && !reviewsOnly}
                      aria-pressed={reviewsOnly}
                      onClick={() => setReviewsOnly(!reviewsOnly)}
                    >
                      {reviewsOnly ? "显示全部任务" : `待我处理 · ${pending.length} 条`}
                    </button>
                  ))}
              </div>
              <ResourceMessage resource={activity.resource} retry={activity.retry} />
              {activity.resource.status === "ready" && (
                <ul className="product-task-list">
                  {(reviewsOnly ? pending : tasks).map((task) => {
                    const taskHref = taskLink(task);
                    return (
                      <li key={`${task.kind}:${task.id}`}>
                        <div className="product-title-row">
                          <a href={taskHref}>
                            <small>#{task.id}</small> {task.title}{" "}
                            <span
                              className={`product-badge ${task.needsReview ? "product-pending" : ""}`}
                            >
                              {task.statusLabel}
                            </span>
                          </a>
                          <a className="product-task-action" href={taskHref}>
                            {task.needsReview ? "处理评审" : "查看结果"} →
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
                            调用工作流 · {task.workflow.name} {task.workflow.version}
                          </a>
                        ) : (
                          <span className="product-task-workflow">
                            {task.kind === "goal" ? "项目目标" : "手动派发"}
                            {task.plan
                              ? ` · 已锁定执行计划 · ${task.plan.stepCount} 步`
                              : " · 待规划"}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {activity.resource.status === "ready" &&
                activity.resource.value.tasks.length === 0 && (
                  <p className="product-muted product-list-empty">暂无项目任务。</p>
                )}
            </section>
          </section>
          <section
            ref={workflowSection}
            tabIndex={-1}
            className="product-workflows"
            aria-label="任务工作流"
          >
            <div className="product-title-row">
              <h2>任务工作流</h2>
              <a className="product-button" href={routeHref({ page: "new-workflow", projectId })}>
                新建任务工作流
              </a>
            </div>
            {activity.resource.status === "loading" && (
              <p role="status" className="product-muted">
                加载中…
              </p>
            )}
            {activity.resource.status === "failed" && (
              <p className="product-muted">工作流列表不可用，可在项目任务区域重试。</p>
            )}
            {activity.resource.status === "ready" && (
              <div className="product-workflow-grid">
                {activity.resource.value.workflows.map((workflow) => {
                  const tasks =
                    activity.resource.status === "ready"
                      ? activity.resource.value.tasks.filter(
                          (task) =>
                            task.workflow?.id === workflow.id &&
                            task.workflow?.version === workflow.version,
                        )
                      : [];
                  return (
                    <article key={`${workflow.id}:${workflow.version}`} className="product-card">
                      <div className="product-title-row">
                        <h3>{workflow.name}</h3>
                        <span
                          className={`product-badge ${workflow.state === "confirmed" ? "product-confirmed" : ""}`}
                        >
                          {workflow.state === "confirmed"
                            ? `已确认 · ${workflow.version}`
                            : `草稿 · ${workflow.version}`}
                        </span>
                      </div>
                      <p className="product-muted">{workflow.description}</p>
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
                          {workflow.state === "confirmed" ? "编辑流程" : "继续编辑"}
                        </a>
                        {workflow.state === "confirmed" && (
                          <a
                            className="product-button product-primary"
                            href={routeHref({
                              page: "dispatch",
                              projectId,
                              workflowId: workflow.id,
                              version: workflow.version,
                            })}
                          >
                            用此流程派发
                          </a>
                        )}
                      </div>
                      {tasks.length > 0 && (
                        <div className="product-workflow-tasks">
                          <small>调用此流程 · {tasks.length} 个任务</small>
                          {tasks.map((task) => (
                            <a
                              key={task.id}
                              href={routeHref({ page: "task", projectId, taskId: task.id })}
                            >
                              #{task.id} {task.title}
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
                  暂无任务工作流。描述工作内容，创建第一个草稿。
                </p>
              )}
          </section>
        </>
      )}
    </main>
  );
}

export function WorkflowComposer({
  projectId,
  projectName,
  mounts,
}: {
  projectId: string;
  projectName: string;
  mounts: ProductMounts;
}) {
  type Attachment = { file: File; id: string };
  const submission = useRef<{
    prompt: string;
    attachments: readonly Attachment[];
    key: string;
  } | null>(null);
  const [prompt, setPrompt] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!mounts.createWorkflow) {
      setError("工作流创建服务尚未接入。描述与附件保留在当前页面，尚未上传或保存。");
      return;
    }
    if (!prompt.trim()) {
      setError("请先描述希望完成的工作。");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      if (
        !submission.current ||
        submission.current.prompt !== prompt ||
        submission.current.attachments !== attachments
      ) {
        submission.current = { prompt, attachments, key: SecureRandom.uuidV4Unsafe() };
      }
      const workflow = await mounts.createWorkflow({
        submissionKey: submission.current.key,
        projectId,
        prompt: prompt.trim(),
        attachments: attachments.map((item) => item.file),
      });
      window.location.hash = routeHref({
        page: "workflow",
        projectId,
        workflowId: workflow.id,
        version: workflow.version,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法创建草稿，请重试。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="product-card product-composer" onSubmit={create}>
      <div className="product-title-row">
        <h2>新建任务工作流</h2>
        <a className="product-badge" href={routeHref({ page: "assistant", projectId })}>
          项目助手 · {projectName}
        </a>
      </div>
      <label className="product-composer-label">
        <span className="product-sr-only">工作内容</span>
        <textarea
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          disabled={busy}
          placeholder="描述你希望完成的工作，以及需要团队协作的方式。"
        />
      </label>
      {attachments.length > 0 && (
        <ul className="product-attachments">
          {attachments.map(({ file, id }, index) => (
            <li key={id}>
              <span>{file.name}</span>
              <button
                type="button"
                disabled={busy}
                aria-label={`移除附件 ${file.name}`}
                onClick={() =>
                  setAttachments((files) => files.filter((_, candidate) => candidate !== index))
                }
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="product-error" role="alert">
          {error}
        </p>
      )}
      <footer className="product-title-row">
        <label className="product-attachment-control">
          ♧ 添加附件
          <input
            aria-label="添加附件"
            type="file"
            multiple
            disabled={busy}
            onChange={(event) => {
              const selected = Array.from(event.currentTarget.files ?? []);
              const items = selected.map((file) => ({ file, id: SecureRandom.uuidV4Unsafe() }));
              setAttachments((files) => [...files, ...items]);
              event.target.value = "";
            }}
          />
        </label>
        <button type="submit" className="product-button product-primary" disabled={busy}>
          {busy ? "创建中…" : "创建工作流草稿 →"}
        </button>
      </footer>
    </form>
  );
}
