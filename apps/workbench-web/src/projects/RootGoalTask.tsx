import { useCallback, useEffect, useRef, useState } from "react";
import * as Effect from "effect/Effect";

import { workbenchFetch } from "../http";
import { useCopy } from "../i18n/LanguageProvider";
import { ProductModal } from "../product-shell/ProductModal";
import { createWorkbenchFilesClient } from "../files/filesClient";
import type { Project } from "./productClient";
import { RootGoalComposer } from "./RootGoalComposer";
import { RootGoalReview } from "./RootGoalReview";
import { RootGoalProgress } from "./RootGoalProgress";
import { RootGoalStepDetails } from "./RootGoalStepDetails";
import {
  hasSavedResult,
  isRootSuccess,
  rootContentEntries,
  RootGoalContent,
  rootStatus,
} from "./RootGoalContent";
import { rootGoalClient, type RootGoalSnapshot } from "./rootGoalClient";
import { routeHref, type TaskDestination } from "./productRoutes";
import type { ProductMounts } from "./productMounts";
import { projectTaskRoute, useProjectTasks } from "./useProjectTasks";
import { useResource } from "./useResource";
import { ResourceMessage } from "../product-shell/ProductShell";
import { TaskDestinationSection } from "./TaskDestinationSection";
import "./rootGoal.css";

export function GoalMaterialLinks({
  projectId,
  taskId,
  materialIds,
}: {
  projectId: string;
  taskId: string;
  materialIds: readonly string[] | undefined;
}) {
  const t = useCopy();
  const [downloadError, setDownloadError] = useState("");
  if (!materialIds?.length) return null;
  const files = createWorkbenchFilesClient(projectId, taskId);
  async function download(materialId: string) {
    setDownloadError("");
    try {
      const response = await workbenchFetch(files.fileUrl(materialId, true));
      if (!response.ok) throw new Error(`文件下载失败 (${response.status})`);
      const encoded = response.headers
        .get("content-disposition")
        ?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
      const name = encoded ? decodeURIComponent(encoded) : materialId;
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = name;
      anchor.click();
      void Effect.runPromise(Effect.sleep("1 second")).then(() => URL.revokeObjectURL(url));
    } catch (cause) {
      setDownloadError(cause instanceof Error ? cause.message : "文件下载失败，请重试。");
    }
  }
  return (
    <ul aria-label={t("已提交附件", "Submitted attachments")}>
      {materialIds.map((materialId) => (
        <li key={materialId}>
          <button type="button" onClick={() => void download(materialId)}>
            {materialId}
          </button>
        </li>
      ))}
      {downloadError && <li role="alert">{downloadError}</li>}
    </ul>
  );
}

function PinnedGoalPlan({
  projectId,
  taskId,
  versionId,
  onClose,
}: {
  projectId: string;
  taskId: string;
  versionId: string;
  onClose: () => void;
}) {
  const t = useCopy();
  const load = useCallback(
    (signal: AbortSignal) => rootGoalClient.pinnedPlan(projectId, taskId, versionId, signal),
    [projectId, taskId, versionId],
  );
  const { resource, retry } = useResource(load);
  return (
    <ProductModal
      title={t("原始执行计划（只读）", "Original execution plan (read-only)")}
      onClose={onClose}
    >
      <p className="break-all">{versionId}</p>
      {resource.status === "ready" ? (
        <>
          <p>
            {t("组织修订 {revision}", "Organization revision {revision}", {
              revision: resource.value.organizationRevision,
            })}
          </p>
          <RootGoalContent value={resource.value.steps} />
        </>
      ) : (
        <ResourceMessage resource={resource} retry={retry} />
      )}
    </ProductModal>
  );
}

export function RootGoalTask({
  project,
  taskId,
  destination,
  openOrganization,
  loadProjectActivity,
  projectActivity,
}: {
  project: Project;
  taskId: string;
  destination?: TaskDestination | undefined;
  openOrganization?: (teamId: string) => void;
  loadProjectActivity?: ProductMounts["loadProjectActivity"];
  projectActivity?: ReturnType<typeof useProjectTasks>;
}) {
  const t = useCopy();
  const ownActivity = useProjectTasks(
    project.id,
    loadProjectActivity,
    projectActivity === undefined,
  );
  const activity = projectActivity ?? ownActivity;
  const [snapshot, setSnapshot] = useState<RootGoalSnapshot>();
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [settledRevision, setSettledRevision] = useState(-1);
  const [openedResult, setOpenedResult] = useState<{ value: unknown }>();
  const [planOpen, setPlanOpen] = useState(false);
  const [retryingSave, setRetryingSave] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const saving = useRef(false);
  const versionId = snapshot?.execution?.workflowVersionId;
  const [selectedStepId, setSelectedStepId] = useState<string>();
  const selectedIndex =
    snapshot?.steps.findIndex(
      (step, index) => String(step.stepId ?? step.id ?? index) === selectedStepId,
    ) ?? -1;
  const selectedStep = snapshot?.steps[selectedIndex];
  function refresh() {
    setRevision((value) => value + 1);
  }
  async function retrySave() {
    if (saving.current) return;
    saving.current = true;
    setRetryingSave(true);
    setSaveError(undefined);
    try {
      await rootGoalClient.retryDelivery(project.id, taskId);
      refresh();
    } catch (cause) {
      setSaveError(
        cause instanceof Error
          ? cause.message
          : t("无法保存结果，请重试。", "Could not save results. Try again."),
      );
    } finally {
      saving.current = false;
      setRetryingSave(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    let delay: AbortController | undefined;
    let reading = false;
    async function read() {
      if (reading || controller.signal.aborted) return;
      delay?.abort();
      reading = true;
      let complete = false;
      try {
        const value = await rootGoalClient.read(project.id, taskId, controller.signal);
        if (controller.signal.aborted) return;
        setSnapshot(value);
        setError(undefined);
        complete =
          value.status === "cancelled" ||
          (isRootSuccess(value.status) && hasSavedResult(value.result) && !value.replyPending);
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : "无法读取任务，请重试。");
      } finally {
        reading = false;
        if (!controller.signal.aborted) setSettledRevision(revision);
        if (!controller.signal.aborted && !complete) {
          delay = new AbortController();
          void Effect.runPromise(Effect.sleep("4 seconds"), { signal: delay.signal }).then(
            () => {
              if (document.visibilityState === "visible") void read();
            },
            () => undefined,
          );
        }
      }
    }
    function visible() {
      if (document.visibilityState === "visible") void read();
    }
    void read();
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", visible);
    return () => {
      controller.abort();
      delay?.abort();
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("online", visible);
    };
  }, [project.id, taskId, revision]);
  const projectTasks = activity.resource.status === "ready" ? activity.resource.value.tasks : [];
  const teamId = snapshot?.teamId;
  const currentRoute = routeHref(projectTaskRoute(project.id, { kind: "goal", id: taskId }));
  return (
    <main className="product-workspace root-goal-page">
      <div className="product-title-row">
        <h1>{t("任务详情 · {project}", "Task details · {project}", { project: project.name })}</h1>
        <div className="product-actions">
          <a
            className="product-button"
            href={routeHref({
              page: "project",
              projectId: project.id,
              section: "tasks",
              focusTaskId: taskId,
            })}
          >
            {t("返回项目", "Back to project")}
          </a>
          {versionId && (
            <button type="button" className="product-button" onClick={() => setPlanOpen(true)}>
              {t("查看原始计划", "View original plan")}
            </button>
          )}
          {teamId && openOrganization && (
            <button
              type="button"
              className="product-button"
              onClick={() => openOrganization(teamId)}
            >
              {t("组织架构", "Organization")}
            </button>
          )}
          <button
            className="product-button"
            onClick={refresh}
            disabled={settledRevision !== revision}
          >
            {t("刷新任务", "Refresh task")}
          </button>
        </div>
      </div>
      <div className="product-actions">
        <label>
          {t("项目任务", "Project tasks")}{" "}
          <select
            value={currentRoute}
            onChange={(event) => {
              window.location.hash = event.target.value;
            }}
          >
            {!projectTasks.some((task) => task.kind === "goal" && task.id === taskId) && (
              <option value={currentRoute}>
                #{taskId} {snapshot?.goal}
              </option>
            )}
            {projectTasks.map((task) => {
              const href = routeHref(projectTaskRoute(project.id, task));
              return (
                <option key={href} value={href}>
                  #{task.id} {task.title}
                </option>
              );
            })}
          </select>
        </label>
        <ResourceMessage resource={activity.resource} retry={activity.retry} />
      </div>
      <p className="product-muted">
        {t(
          "任务 {task} · 仅与根节点对话，子任务进度只读。",
          "Task {task} · Chat with the root agent only. Subtask progress is read-only.",
          { task: taskId },
        )}
      </p>
      {error && (
        <div className="product-error" role="alert">
          <p>{error}</p>
          <button className="product-button" onClick={refresh}>
            {t("重新读取任务", "Refresh task")}
          </button>
        </div>
      )}
      {!snapshot && !error && <p role="status">{t("正在读取任务…", "Loading…")}</p>}
      {snapshot && (
        <>
          <section className="product-card root-goal-section root-goal-summary">
            <h2>{t("原始目标", "Original goal")}</h2>
            <p className="root-goal-copy">{snapshot.goal}</p>
            <p className="product-badge" role="status" aria-label={t("任务状态", "Task status")}>
              {isRootSuccess(snapshot.status)
                ? hasSavedResult(snapshot.result)
                  ? t("已完成", "Completed")
                  : t("待保存正式结果", "Waiting to save formal results")
                : rootStatus(snapshot.status, t)}
            </p>
            <p className="product-muted">
              {t(
                "进度从服务端自动更新；子任务完成不等于团队正式交付。",
                "Progress updates automatically. Completing subtasks does not mean the team has delivered the final result.",
              )}
            </p>
          </section>
          <div className="product-detail-grid">
            <div className="root-goal-section">
              <section
                className="product-card root-goal-section"
                aria-label={t("根节点会话", "Root agent conversation")}
              >
                <h2>{t("根节点会话", "Root agent conversation")}</h2>
                {snapshot.conversation?.length ? (
                  <ol
                    className="root-goal-steps"
                    aria-label={t("根节点与用户对话历史", "Root agent conversation history")}
                  >
                    {snapshot.conversation.map((entry) => (
                      <li key={entry.id}>
                        <p className="product-muted">
                          {entry.role === "user"
                            ? t("用户", "User")
                            : entry.id.startsWith("rejected/") && entry.actorId === "workbench"
                              ? t("工作台", "Workbench")
                              : t("根节点", "Root agent")}{" "}
                          · {entry.actorId}
                        </p>
                        <p className="root-goal-copy">{entry.text}</p>
                        <GoalMaterialLinks
                          projectId={project.id}
                          taskId={taskId}
                          materialIds={entry.materialIds}
                        />
                      </li>
                    ))}
                  </ol>
                ) : snapshot.message ? (
                  <RootGoalContent value={snapshot.message} />
                ) : (
                  <p>
                    {t(
                      "根节点尚未回复。可以补充材料，或刷新查看进展。",
                      "The root agent has not replied yet. Add materials or refresh to check progress.",
                    )}
                  </p>
                )}
                {!snapshot.conversation?.some((entry) => entry.materialIds?.length) && (
                  <GoalMaterialLinks
                    projectId={project.id}
                    taskId={taskId}
                    materialIds={snapshot.materialIds}
                  />
                )}
                {snapshot.conversation?.length &&
                snapshot.message !== snapshot.conversation.at(-1)?.text ? (
                  <div className="product-muted" role="status">
                    <RootGoalContent value={snapshot.message} />
                  </div>
                ) : null}
                {snapshot.status !== "cancelled" && (
                  <p className="product-muted">
                    {t(
                      "缺材料、岗位不可执行、分支失败或保存失败时，请在下方向根节点补充信息或请求恢复当前任务，复用仍有效的产出。人工评审须由指定评审人在评审面板处理，对话消息不能代替评审记录。",
                      "If materials are missing, a role is unavailable, or a branch or save fails, add information below or ask the root agent to resume and reuse valid outputs. The assigned reviewer must record their decision in the review panel; chat messages do not count as reviews.",
                    )}
                  </p>
                )}
              </section>
              {!error && snapshot.status !== "cancelled" && (
                <RootGoalComposer project={project} taskId={taskId} onSent={refresh} />
              )}
              <RootGoalReview
                projectId={project.id}
                snapshot={snapshot}
                onChanged={refresh}
                destination={destination?.section === "review" ? destination : undefined}
              />
            </div>
            <section
              className="product-card root-goal-section root-goal-progress"
              aria-label={t("子任务进度（只读）", "Subtask progress (read-only)")}
            >
              <h2>{t("子任务进度（只读）", "Subtask progress (read-only)")}</h2>
              <p className="product-muted">
                {t(
                  "执行岗位、输入、依赖、尝试和产出由根节点安排。这里不提供对岗位或内部线程的续聊入口。",
                  "The root agent manages roles, inputs, dependencies, attempts, and outputs. You cannot continue internal conversations here.",
                )}
              </p>
              {snapshot.steps.length ? (
                <>
                  <RootGoalProgress
                    steps={snapshot.steps}
                    selectedStepId={selectedStepId}
                    onSelectStep={setSelectedStepId}
                  />
                  {selectedStep && selectedStepId && (
                    <RootGoalStepDetails
                      key={JSON.stringify([
                        project.id,
                        taskId,
                        selectedStepId,
                        selectedStep.attempt,
                      ])}
                      projectId={project.id}
                      taskId={taskId}
                      stepId={selectedStepId}
                      title={String(
                        selectedStep.title ??
                          selectedStep.name ??
                          t("子任务 {count}", "Subtask {count}", { count: selectedIndex + 1 }),
                      )}
                      step={selectedStep}
                      onClose={() => setSelectedStepId(undefined)}
                      onSelectStep={setSelectedStepId}
                    />
                  )}
                  <details>
                    <summary>
                      {t(
                        "查看子任务输入、依赖与产出",
                        "View subtask inputs, dependencies, and outputs",
                      )}
                    </summary>
                    <ol className="root-goal-steps">
                      {rootContentEntries(snapshot.steps).map((entry) => (
                        <li key={entry.key}>
                          <RootGoalContent value={entry.value} />
                        </li>
                      ))}
                    </ol>
                  </details>
                </>
              ) : (
                <p>
                  {snapshot.status === "cancelled"
                    ? t(
                        "任务取消前未派发子任务。",
                        "No subtasks were dispatched before cancellation.",
                      )
                    : t(
                        "根节点尚未派发子任务。目标已归当前任务，可在原会话补充信息，无需重新提交目标。",
                        "The root agent has not assigned any subtasks yet. Your goal is already linked to this task. Add information in the existing conversation without resubmitting the goal.",
                      )}
                </p>
              )}
            </section>
          </div>
          <TaskDestinationSection
            active={destination?.section === "results"}
            className="product-card root-goal-section root-goal-result"
            label={t("任务结果", "Task results")}
          >
            <h2>{t("任务结果", "Task results")}</h2>
            {hasSavedResult(snapshot.result) ? (
              <>
                <RootGoalContent value={snapshot.result} />
                <a
                  className="product-button"
                  href="#formal-result"
                  onClick={(event) => {
                    event.preventDefault();
                    setOpenedResult({ value: snapshot.result });
                  }}
                >
                  {t("打开正式交付物", "Open formal deliverable")}
                </a>
              </>
            ) : snapshot.status === "pending_delivery" ? (
              <>
                <p role="status">
                  {t(
                    "结果保存失败，已完成的执行与评审已保留。",
                    "Saving results failed. Completed steps and reviews are preserved.",
                  )}
                </p>
                <button
                  type="button"
                  className="product-button"
                  disabled={retryingSave || settledRevision !== revision}
                  onClick={() => void retrySave()}
                >
                  {retryingSave
                    ? t("正在保存结果…", "Saving results…")
                    : t("重试保存结果", "Retry saving results")}
                </button>
                {saveError && <p role="alert">{saveError}</p>}
              </>
            ) : snapshot.status === "cancelled" ? (
              <p>
                {t(
                  "任务已取消，未保存正式交付物。",
                  "The task was cancelled before a deliverable was saved.",
                )}
              </p>
            ) : (
              <p>
                {t(
                  "尚无已保存的正式交付物。根节点须收齐必要子任务的有效产出、通过适用必审并保存正式结果，任务才能完成。可向根节点询问具体缺项或请求重试保存，无需重跑有效分支。",
                  "No final deliverable has been saved. To complete the task, the root agent must collect valid subtask outputs, pass any required reviews, and save the final result. Ask what is missing or request another save without rerunning valid branches.",
                )}
              </p>
            )}
          </TaskDestinationSection>
        </>
      )}
      {planOpen && versionId && (
        <PinnedGoalPlan
          key={versionId}
          projectId={project.id}
          taskId={taskId}
          versionId={versionId}
          onClose={() => setPlanOpen(false)}
        />
      )}
      {openedResult && (
        <ProductModal
          title={t("正式交付物", "Formal deliverable")}
          onClose={() => setOpenedResult(undefined)}
        >
          <RootGoalContent value={openedResult.value} />
        </ProductModal>
      )}
    </main>
  );
}
