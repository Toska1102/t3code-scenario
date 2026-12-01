import { useCallback, useEffect, useRef, useState } from "react";
import * as Effect from "effect/Effect";

import { workbenchFetch } from "../http";
import { useCopy } from "../i18n/LanguageProvider";
import { ProductModal } from "../product-shell/ProductModal";
import { createWorkbenchFilesClient } from "../files/filesClient";
import { productClient, type Project } from "./productClient";
import { RootGoalComposer } from "./RootGoalComposer";
import { RootGoalReview } from "./RootGoalReview";
import { RootGoalStepDetails } from "./RootGoalStepDetails";
import { hasSavedResult, isRootSuccess, RootGoalContent } from "./RootGoalContent";
import { rootGoalClient, type RootGoalSnapshot } from "./rootGoalClient";
import { routeHref, type TaskDestination } from "./productRoutes";
import type { ProductMounts } from "./productMounts";
import { projectTaskRoute, useProjectTasks } from "./useProjectTasks";
import { useResource } from "./useResource";
import { ResourceMessage } from "../product-shell/ProductShell";
import { TaskDestinationSection } from "./TaskDestinationSection";
import { TaskDetailPage } from "../workbench/task-detail/TaskDetailPage";
import { goalStepId, legacyGoalDetail, taskListStatus } from "./taskDetailProjection";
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
      className="original-plan-modal"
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
  openAgents,
  navigate,
}: {
  project: Project;
  taskId: string;
  destination?: TaskDestination | undefined;
  openOrganization?: (teamId: string) => void;
  loadProjectActivity?: ProductMounts["loadProjectActivity"];
  projectActivity?: ReturnType<typeof useProjectTasks>;
  openAgents?: () => void;
  navigate?: import("./productMounts").TaskMountContext["navigate"];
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
          (isRootSuccess(value.status) &&
            (value.directAnswer || hasSavedResult(value.result)) &&
            !value.replyPending);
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
  const loadTeam = useCallback(
    async (signal: AbortSignal) => {
      if (!teamId) return undefined;
      const { teams } = await productClient.teams(signal);
      return teams.find((team) => team.id === teamId);
    },
    [teamId],
  );
  const { resource: teamResource } = useResource(loadTeam);
  const team = teamResource.status === "ready" ? teamResource.value : undefined;
  const detail = snapshot ? (snapshot.detail ?? legacyGoalDetail(snapshot, t)) : undefined;
  const roleName = snapshot?.rootRoleName;
  const conversationLabel = roleName
    ? t("与{role}的会话", "Conversation with {role}", { role: roleName })
    : t("根节点会话", "Root agent conversation");
  const tasks = projectTasks.map((task) => ({
    taskId: task.id,
    title: task.title,
    status: taskListStatus(task),
  }));
  if (detail && !tasks.some((task) => task.taskId === taskId)) tasks.unshift(detail);
  const taskRoute = { page: "goal-task" as const, projectId: project.id, taskId };
  return (
    <div className="h-[calc(100dvh-80px)] min-h-0">
      <TaskDetailPage
        projectName={project.name}
        team={{ name: team?.name ?? "", description: team?.description ?? "" }}
        tasks={tasks}
        selectedTaskId={taskId}
        onSelectTask={(id) => {
          const task = projectTasks.find((item) => item.id === id);
          if (task) window.location.hash = routeHref(projectTaskRoute(project.id, task));
        }}
        onBackToProject={() => {
          window.location.hash = routeHref({
            page: "project",
            projectId: project.id,
            section: "tasks",
            focusTaskId: taskId,
          });
        }}
        {...(openAgents && { onOpenAgentConnections: openAgents })}
        {...(navigate && {
          onDescribeGoal: () => navigate({ page: "assistant", projectId: project.id }),
          onOpenProjectSettings: () => navigate({ page: "settings", projectId: project.id }),
        })}
        {...(teamId && openOrganization && { onOpenOrganization: () => openOrganization(teamId) })}
        readOnly
        showNavigation={false}
        goalSnapshot={detail}
        taskListNotice={<ResourceMessage resource={activity.resource} retry={activity.retry} />}
        goalHeader={
          <>
            {versionId && (
              <button type="button" className="product-button" onClick={() => setPlanOpen(true)}>
                {t("查看原始计划", "View original plan")}
              </button>
            )}
            <button
              type="button"
              className="product-button"
              onClick={refresh}
              disabled={settledRevision !== revision}
            >
              {error ? t("重新读取任务", "Retry loading task") : t("刷新任务", "Refresh task")}
            </button>
            {error ? (
              <p role="alert">{error}</p>
            ) : (
              !snapshot && <p role="status">{t("正在读取任务…", "Loading…")}</p>
            )}
          </>
        }
        renderGoalStepDetails={(node, close, select) => {
          const step = snapshot?.steps.find((entry, index) => goalStepId(entry, index) === node.id);
          if (!step) return null;
          return (
            <RootGoalStepDetails
              key={JSON.stringify([project.id, taskId, node.id, step.attempt])}
              projectId={project.id}
              taskId={taskId}
              stepId={node.id}
              title={node.title}
              step={{ ...step, executor: node.agentName }}
              snapshot={detail}
              onClose={close}
              onSelectStep={select}
            />
          );
        }}
        rootConversation={
          snapshot && (
            <div className="root-goal-section">
              <section className="product-card root-goal-section" aria-label={conversationLabel}>
                <h2>{conversationLabel}</h2>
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
                            : entry.actorId === "workbench"
                              ? t("工作台", "Workbench")
                              : (roleName ?? t("根节点", "Root agent"))}{" "}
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
                      "缺材料、岗位不可执行、分支失败或保存失败时，请在会话栏补充信息或请求恢复当前任务，复用仍有效的产出。人工评审须由指定评审人在评审面板处理，对话消息不能代替评审记录。",
                      "If materials are missing, a role is unavailable, or a branch or save fails, add information in the conversation panel or ask to resume and reuse valid outputs. The assigned reviewer must record their decision in the review panel; chat messages do not count as reviews.",
                    )}
                  </p>
                )}
              </section>
              {!error && snapshot.status !== "cancelled" && (
                <RootGoalComposer
                  project={project}
                  taskId={taskId}
                  onSent={refresh}
                  {...(roleName && { rootRoleName: roleName })}
                />
              )}
            </div>
          )
        }
        reviewSlot={
          snapshot && (
            <RootGoalReview
              projectId={project.id}
              snapshot={snapshot}
              onChanged={refresh}
              destination={destination?.section === "review" ? destination : undefined}
            />
          )
        }
        resultsSlot={
          snapshot && (
            <TaskDestinationSection
              active={destination?.section === "results"}
              className="product-card root-goal-section"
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
              ) : snapshot.directAnswer ? (
                <p>
                  {t("直接回答在任务会话中。", "The direct answer is in the task conversation.")}
                </p>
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
          )
        }
        reviewHref={routeHref({ ...taskRoute, destination: { section: "review" } })}
        resultsHref={routeHref({ ...taskRoute, destination: { section: "results" } })}
      />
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
    </div>
  );
}
