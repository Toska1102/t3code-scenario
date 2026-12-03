import type { WorkbenchTaskReplanChanges } from "@t3tools/contracts";
import { RootGoalComposer } from "./RootGoalComposer";
import { GoalMarkdown } from "./GoalMarkdown";
import { GoalPlanDialog, PlanChangeSummary, type GoalPlanStep } from "./GoalPlanDialog";
import { useWorkbenchIdentity } from "../WorkbenchSession";
import { useCallback, useEffect, useRef, useState } from "react";
import * as Effect from "effect/Effect";

import { workbenchFetch } from "../http";
import { useCopy } from "../i18n/LanguageProvider";
import { ProductModal } from "../product-shell/ProductModal";
import { createWorkbenchFilesClient } from "../files/filesClient";
import { productClient, type Project } from "./productClient";
import { TaskMessageComposer } from "./TaskMessageComposer";
import { taskMessagePort } from "./taskMessagePort";
import { taskComposerContext } from "./taskComposerContext";
import { GoalDraftPanel } from "./GoalDraftPanel";
import { ProjectChat, usePinnedStepScope, useRefreshProjectChat } from "./ProjectChat";
import { RootGoalAdjustment } from "./RootGoalAdjustment";
import { RootGoalReview, useTaskReview } from "./RootGoalReview";
import { RootGoalStepDetails } from "./RootGoalStepDetails";
import { hasSavedResult, isRootSuccess, rootStatus, RootGoalContent } from "./RootGoalContent";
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

function resultBody(value: unknown) {
  return value && typeof value === "object" && "content" in value ? value.content : value;
}

function downloadGoalResult(value: unknown) {
  const body = resultBody(value);
  const markdown = typeof body === "string";
  const blob = new Blob([markdown ? body : JSON.stringify(value, null, 2)], {
    type: markdown ? "text/markdown;charset=utf-8" : "application/json",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = markdown ? "task-result.md" : "task-result.json";
  link.click();
  void Effect.runPromise(Effect.sleep("1 second")).then(() => URL.revokeObjectURL(url));
}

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
  revised,
  onClose,
}: {
  projectId: string;
  taskId: string;
  versionId: string;
  revised: boolean;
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
      title={
        revised
          ? t("当前执行计划", "Current execution plan")
          : t("原始执行计划（只读）", "Original execution plan (read-only)")
      }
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

function ReplanPlanDialog({
  projectId,
  taskId,
  title,
  versionId,
  stale,
  onViewLatest,
  onConfirm,
  onClose,
  changes,
}: {
  projectId: string;
  taskId: string;
  title: string;
  versionId: string;
  stale: boolean;
  onViewLatest: () => void;
  onConfirm: () => Promise<void>;
  onClose: () => void;
  changes?: WorkbenchTaskReplanChanges | undefined;
}) {
  const t = useCopy();
  const load = useCallback(
    (signal: AbortSignal) => rootGoalClient.pinnedPlan(projectId, taskId, versionId, signal),
    [projectId, taskId, versionId],
  );
  const { resource, retry } = useResource(load);
  if (resource.status !== "ready")
    return (
      <ProductModal title={title} onClose={onClose}>
        <ResourceMessage resource={resource} retry={retry} />
      </ProductModal>
    );
  const steps: GoalPlanStep[] = resource.value.steps.map((step) => ({
    id: step.id,
    taskType: step.taskType,
    role: step.nodeId,
    input: step.input,
    expectedOutput: step.expectedOutput,
    dependsOn: step.dependsOn,
    reviews: step.reviewRules?.map((rule) => rule.ruleId) ?? step.reviewRuleIds ?? [],
  }));
  return (
    <GoalPlanDialog
      title={title}
      versionId={resource.value.versionId}
      steps={steps}
      materials={resource.value.materialIds ?? []}
      stale={stale}
      changes={changes}
      confirmLabel={t("结束旧轮并开始新版", "End old round and start new version")}
      consequence={t(
        "确认后旧轮结束并进入只读历史。新版从头执行，所有步骤和评审重新开始，不继承旧产出或签批。",
        "Confirming ends the old round into read-only history. The new version starts from zero and redoes every step and review without old outputs or signatures.",
      )}
      onViewLatest={onViewLatest}
      onConfirm={onConfirm}
      onClose={onClose}
    />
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
  const refreshChat = useRefreshProjectChat();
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
  const [planOpen, setPlanOpen] = useState<"original" | "current" | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [retryingSave, setRetryingSave] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [cancellingReplan, setCancellingReplan] = useState(false);
  const [replanError, setReplanError] = useState<string>();
  const [replanPlanOpen, setReplanPlanOpen] = useState(false);
  const replanOpener = useRef<HTMLButtonElement>(null);
  const [confirmingReplan, setConfirmingReplan] = useState(false);
  const saving = useRef(false);
  const versionId = snapshot?.execution?.workflowVersionId;
  const originalPlanVersionId = snapshot?.originalPlanVersionId ?? versionId;
  const selectedPlanVersionId = planOpen === "original" ? originalPlanVersionId : versionId;
  function refresh() {
    setRevision((value) => value + 1);
  }
  async function cancelReplan() {
    const requestId = snapshot?.taskReplan?.requestId;
    if (!requestId || cancellingReplan) return;
    setCancellingReplan(true);
    setReplanError(undefined);
    try {
      await rootGoalClient.cancelTaskChange(project.id, taskId, { requestId });
      refresh();
    } catch (cause) {
      setReplanError(
        cause instanceof Error
          ? cause.message
          : t("无法取消重规划，请重试。", "Could not cancel replanning. Try again."),
      );
    } finally {
      setCancellingReplan(false);
    }
  }
  async function confirmReplan(planVersionId: string) {
    if (confirmingReplan) return;
    setConfirmingReplan(true);
    setReplanError(undefined);
    try {
      await rootGoalClient.confirmTaskChange(project.id, taskId, {
        // One intent per locked version: repeats and lost receipts replay it.
        requestId: `replan-confirm/${planVersionId}`,
        planVersionId,
      });
      setReplanPlanOpen(false);
      refresh();
    } catch (cause) {
      setReplanError(
        cause instanceof Error
          ? cause.message
          : t("无法确认新版计划，请返回最新计划。", "Could not confirm the new plan."),
      );
      throw cause;
    } finally {
      setConfirmingReplan(false);
    }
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
            !value.replyPending &&
            !value.adjustmentPending);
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
  const reviewRead = useTaskReview(snapshot);
  const detail = snapshot ? (snapshot.detail ?? legacyGoalDetail(snapshot, t)) : undefined;
  // One team read serves both the root role name and the roles offered under `@`.
  const loadOrganization = useCallback(
    async (signal: AbortSignal) =>
      teamId ? (await productClient.organization(teamId, signal)).organization : undefined,
    [teamId],
  );
  const { resource: organizationResource } = useResource(loadOrganization);
  const organization =
    organizationResource.status === "ready" ? organizationResource.value : undefined;
  const roleName =
    snapshot?.rootRoleName ??
    organization?.nodes.find((node) => node.id === organization.rootNodeId)?.name;
  const conversationLabel = t("任务会话记录", "Task conversation history");
  const composerContext = taskComposerContext({
    taskId,
    title: snapshot?.goal ?? taskId,
    steps: snapshot?.steps ?? [],
    organization,
    rootName: roleName,
    planVersionId: snapshot?.execution?.workflowVersionId,
  });
  const composerPort = taskMessagePort({
    taskId,
    readGoal: (signal) => rootGoalClient.read(project.id, taskId, signal),
    rootRoleId: composerContext.rootRole?.id,
    paused: snapshot?.taskReplan !== undefined,
    clients: {
      message: (input) =>
        rootGoalClient.message(project.id, taskId, input, new AbortController().signal),
      submitRoleChat: (input) => productClient.submitRoleChat(project.id, input),
      adjust: (input) => rootGoalClient.adjust(project.id, taskId, input),
      changeTask: (input) => rootGoalClient.changeTask(project.id, taskId, input),
      upload: async (item) => {
        const material = await createWorkbenchFilesClient(project.id, taskId).upload({
          localId: item.localId,
          name: item.name,
          file: item.file,
          status: "ready",
          ...(item.previousMaterialId && { previousMaterialId: item.previousMaterialId }),
        });
        return { materialId: material.materialId, name: item.name };
      },
    },
  });
  const tasks = projectTasks.map((task) => ({
    taskId: task.id,
    title: task.title,
    status: taskListStatus(task),
  }));
  if (detail && !tasks.some((task) => task.taskId === taskId)) tasks.unshift(detail);
  const pinnedStep = usePinnedStepScope();
  const composerStep =
    pinnedStep?.taskId === taskId
      ? { stepId: pinnedStep.stepId, attempt: pinnedStep.attempt }
      : destination?.section === "step"
        ? { stepId: destination.stepId, attempt: destination.attempt }
        : undefined;
  const identity = useWorkbenchIdentity();
  const storageKey = `workbench:root-draft:${JSON.stringify([
    identity.sessionId ?? "browser",
    project.id,
    taskId,
    ...(composerStep ? [composerStep.stepId, composerStep.attempt] : []),
  ])}`;
  const stepScopes = snapshot?.steps
    .filter(
      (step) =>
        step.status !== "cancelled" &&
        typeof step.id === "string" &&
        step.id.trim() !== "" &&
        Number.isSafeInteger(Number(step.attempt)) &&
        Number(step.attempt) > 0,
    )
    .map((step) => ({
      taskId,
      stepId: String(step.id),
      attempt: Number(step.attempt),
      label: `${step.id} · #${step.attempt}`,
    }));
  const taskRoute = { page: "goal-task" as const, projectId: project.id, taskId };
  const resultId = destination?.section === "results" ? destination.resultId : undefined;
  const currentResult = snapshot?.result;
  const historicalResultMessage =
    resultId !== undefined
      ? snapshot?.conversation?.find(
          (message) => message.id === resultId && message.role === "assistant",
        )
      : undefined;
  const historicalResult = historicalResultMessage;
  const displayedResult =
    !resultId ||
    (typeof currentResult === "object" &&
      currentResult &&
      "id" in currentResult &&
      currentResult.id === resultId)
      ? currentResult
      : historicalResult
        ? { id: historicalResult.id, text: historicalResult.text }
        : null;
  // Provenance rides the exact result record: the current saved result, or the recorded
  // conversation entry for an older resultId. Legacy records without it stay readable.
  const currentIsDisplayed =
    displayedResult !== null &&
    currentResult &&
    typeof currentResult === "object" &&
    "id" in currentResult &&
    currentResult.id === resultId;
  const resultProvenance = currentIsDisplayed
    ? (currentResult as {
        planVersionId?: string;
        attempts?: readonly { stepId: string; attempt: number }[];
      })
    : historicalResultMessage?.resultProvenance;
  const provenanceLabel =
    resultProvenance?.planVersionId || resultProvenance?.attempts?.length
      ? [
          resultProvenance.planVersionId &&
            t("计划版本 {plan}", "Plan version {plan}", {
              plan: resultProvenance.planVersionId,
            }),
          resultProvenance.attempts?.length &&
            t("采用 {attempts}", "Uses {attempts}", {
              attempts: resultProvenance.attempts
                .map(({ stepId, attempt }) => `${stepId}/${attempt}`)
                .join(", "),
            }),
        ]
          .filter(Boolean)
          .join(" · ")
      : undefined;
  return (
    <div className="goal-task-workspace">
      <TaskDetailPage
        projectName={project.name}
        team={{ name: team?.name ?? "", description: team?.description ?? "" }}
        tasks={tasks}
        selectedTaskId={taskId}
        stepDestination={destination?.section === "step" ? destination : undefined}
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
          onOpenProjectSettings: () => navigate({ page: "settings", projectId: project.id }),
        })}
        {...(teamId && openOrganization && { onOpenOrganization: () => openOrganization(teamId) })}
        readOnly
        showNavigation={false}
        goalSnapshot={detail}
        draftSlot={
          snapshot?.draft &&
          !snapshot.startConfirmation &&
          snapshot.status !== "cancelled" && (
            <GoalDraftPanel
              projectId={project.id}
              snapshot={{ ...snapshot, draft: snapshot.draft }}
              onChanged={refresh}
            />
          )
        }
        taskListNotice={<ResourceMessage resource={activity.resource} retry={activity.retry} />}
        goalHeader={
          <>
            {snapshot?.originalPlanVersionId && versionId && (
              <button
                type="button"
                className="product-button"
                onClick={() => setPlanOpen("current")}
              >
                {t("查看当前计划", "View current plan")}
              </button>
            )}
            {originalPlanVersionId && (
              <button
                type="button"
                className="product-button"
                onClick={() => setPlanOpen("original")}
              >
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
            {snapshot?.status === "pending_delivery" && (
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
            )}
            {saveError && <p role="alert">{saveError}</p>}
            {snapshot?.launchProgress && (
              <p role="status">
                {
                  {
                    confirmed: t("已确认，等待启动执行", "Confirmed. Waiting to start"),
                    started: t("执行已启动", "Execution started"),
                    dispatched: t("步骤已派发", "Steps dispatched"),
                    running: t("Agent 正在执行", "Agent is working"),
                  }[snapshot.launchProgress]
                }
              </p>
            )}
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
              key={JSON.stringify([project.id, taskId, node.id, node.attempt])}
              projectId={project.id}
              taskId={taskId}
              stepId={node.id}
              title={node.title}
              step={
                node.attempt === step.attempt || node.attempt === undefined
                  ? { ...step, executor: node.agentName }
                  : { attempt: node.attempt, executor: node.agentName }
              }
              currentAttempt={typeof step.attempt === "number" ? step.attempt : undefined}
              snapshot={detail}
              onClose={close}
              onSelectStep={select}
              readActivity={rootGoalClient.stepActivity}
            />
          );
        }}
        projectChat={
          <ProjectChat
            project={project}
            task={{ taskId }}
            {...(stepScopes?.length ? { stepScopes } : {})}
            {...(detail && { taskTitle: detail.title })}
            routerComposer={snapshot?.status === "draft"}
            taskActions={
              snapshot &&
              detail && (
                <RootGoalAdjustment
                  key={taskId}
                  projectId={project.id}
                  snapshot={snapshot}
                  detail={detail}
                  onSent={() => {
                    refresh();
                    refreshChat();
                  }}
                />
              )
            }
          >
            {snapshot && (
              <>
                <details
                  className="project-chat-legacy"
                  onToggle={(event) => setHistoryOpen(event.currentTarget.open)}
                >
                  <summary>{conversationLabel}</summary>
                  {historyOpen && (
                    <div className="goal-thread-history">
                      {snapshot.conversation?.length ? (
                        <ol
                          className="goal-thread-messages"
                          aria-label={t("任务会话记录", "Task conversation history")}
                        >
                          {snapshot.conversation.map((entry) => (
                            <li key={entry.id} data-role={entry.role}>
                              <p className="goal-thread-speaker" data-actor-id={entry.actorId}>
                                {entry.role === "user"
                                  ? t("用户", "User")
                                  : entry.actorId === "workbench"
                                    ? t("工作台", "Workbench")
                                    : (roleName ?? t("项目助手", "Project assistant"))}
                              </p>
                              <GoalMarkdown text={entry.text} />
                              {entry.preview?.planVersionId !== undefined &&
                                !snapshot.taskReplan?.confirmation &&
                                snapshot.taskReplan?.preview?.planVersionId ===
                                  entry.preview.planVersionId && (
                                  <button
                                    type="button"
                                    className="product-button"
                                    onClick={(event) => {
                                      replanOpener.current = event.currentTarget;
                                      setReplanPlanOpen(true);
                                    }}
                                  >
                                    {t("查看完整计划", "View full plan")}
                                  </button>
                                )}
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
                        <p className="product-muted">{t("暂无消息。", "No messages yet.")}</p>
                      )}
                      {!snapshot.conversation?.some((entry) => entry.materialIds?.length) && (
                        <GoalMaterialLinks
                          projectId={project.id}
                          taskId={taskId}
                          materialIds={snapshot.materialIds}
                        />
                      )}
                    </div>
                  )}
                </details>
                {(!historyOpen || snapshot.conversation?.length) &&
                  snapshot.message &&
                  snapshot.message !== snapshot.conversation?.at(-1)?.text && (
                    <div className="goal-thread-status px-3 py-2" role="status">
                      <RootGoalContent value={snapshot.message} />
                    </div>
                  )}
                {snapshot.taskReplan && (
                  <div className="goal-thread-status px-3 py-2" role="status">
                    {snapshot.taskReplan.restore ? (
                      <p>{t("正在恢复旧轮…", "Restoring the old round…")}</p>
                    ) : (
                      <>
                        <p>
                          {snapshot.taskReplan.confirmation
                            ? {
                                confirmed: t("已锁定新版计划", "New plan locked"),
                                stopping: t("正在结束旧轮…", "Ending the old round…"),
                                starting: t("正在启动新版…", "Starting the new version…"),
                                started: t("新版已启动", "New version started"),
                                dispatched: t("新版步骤已派发", "New version steps dispatched"),
                                running: t("新版 Agent 正在执行", "New version agent is working"),
                                failed: t("新版启动失败", "New version failed to start"),
                              }[snapshot.replanProgress ?? "stopping"]
                            : snapshot.taskReplan.preview?.status === "ready"
                              ? t("新版完整计划待确认", "New full plan ready to confirm")
                              : snapshot.taskReplan.preview?.status === "failed"
                                ? t("新版计划生成失败", "Could not generate the new plan")
                                : t("正在生成新版计划…", "Generating the new plan…")}
                        </p>
                        {snapshot.taskReplan.confirmation?.launch === "stopping" &&
                          snapshot.taskReplan.pause !== "paused" && (
                            <p className="product-muted">
                              {t(
                                "旧轮仍有写入或调度能力，正在等待停妥；新版开始前不会派发。",
                                "The old round can still write or schedule; waiting for it to stop before the new version starts.",
                              )}
                            </p>
                          )}
                        {snapshot.taskReplan.preview?.changes && (
                          <PlanChangeSummary changes={snapshot.taskReplan.preview.changes} />
                        )}
                        {!snapshot.taskReplan.confirmation &&
                          snapshot.taskReplan.preview?.planVersionId && (
                            <button
                              type="button"
                              className="product-button product-primary"
                              disabled={confirmingReplan}
                              onClick={(event) => {
                                replanOpener.current = event.currentTarget;
                                setReplanPlanOpen(true);
                              }}
                            >
                              {t("查看完整计划", "View full plan")}
                            </button>
                          )}
                        {!snapshot.taskReplan.confirmation && (
                          <button
                            type="button"
                            className="product-button"
                            disabled={cancellingReplan}
                            onClick={() => void cancelReplan()}
                          >
                            {t("取消重规划并恢复执行", "Cancel replan and resume execution")}
                          </button>
                        )}
                        {snapshot.taskReplan.confirmation?.launch === "failed" && (
                          <button
                            type="button"
                            className="product-button product-primary"
                            disabled={confirmingReplan}
                            onClick={() =>
                              void confirmReplan(snapshot.taskReplan!.confirmation!.planVersionId)
                            }
                          >
                            {t("重试启动新版", "Retry starting the new version")}
                          </button>
                        )}
                        {snapshot.taskReplan.confirmation?.failure && (
                          <p role="alert">{snapshot.taskReplan.confirmation.failure}</p>
                        )}
                        {replanError && <p role="alert">{replanError}</p>}
                      </>
                    )}
                  </div>
                )}
                {!snapshot.taskReplan &&
                  snapshot.replanProgress &&
                  ["stopping", "starting", "started", "dispatched", "running", "failed"].includes(
                    snapshot.replanProgress,
                  ) && (
                    <p className="goal-thread-status px-3 py-2" role="status">
                      {
                        {
                          stopping: t("正在结束旧轮…", "Ending the old round…"),
                          starting: t("正在启动新版…", "Starting the new version…"),
                          started: t("新版已启动", "New version started"),
                          dispatched: t("新版步骤已派发", "New version steps dispatched"),
                          running: t("新版 Agent 正在执行", "New version agent is working"),
                          failed: t("新版启动失败", "New version failed to start"),
                        }[snapshot.replanProgress]
                      }
                    </p>
                  )}
                {!error &&
                  snapshot.status !== "cancelled" &&
                  snapshot.status !== "draft" &&
                  // The whole first plan (generating through its clarification) keeps the legacy
                  // composer, so the shared scoped draft never switches shape mid-plan; the
                  // unified box owns every task whose plan is saved.
                  (snapshot.canEditReviewRequirements === true ||
                  (snapshot.draft !== undefined && snapshot.startConfirmation === undefined) ||
                  (snapshot.execution?.workflowVersionId === undefined &&
                    (snapshot.status === "queued" ||
                      snapshot.status === "planning" ||
                      snapshot.status === "failed")) ? (
                    <RootGoalComposer
                      project={project}
                      taskId={taskId}
                      {...(composerStep && { step: composerStep })}
                      firstPlan={Boolean(snapshot.draft && !snapshot.startConfirmation)}
                      onSent={() => {
                        refresh();
                        refreshChat();
                      }}
                      {...(roleName && { rootRoleName: roleName })}
                    />
                  ) : (
                    <TaskMessageComposer
                      // A scope change must remount so its draft and files follow the new key.
                      key={storageKey}
                      context={composerContext}
                      port={composerPort}
                      storageKey={storageKey}
                      {...(composerStep && { step: composerStep })}
                      onSent={() => {
                        refresh();
                        refreshChat();
                      }}
                    />
                  ))}
              </>
            )}
          </ProjectChat>
        }
        reviewSlot={
          snapshot && (
            <RootGoalReview
              projectId={project.id}
              snapshot={snapshot}
              reviewRead={reviewRead}
              onChanged={refresh}
              destination={destination?.section === "review" ? destination : undefined}
            />
          )
        }
        resultsSlot={
          snapshot && (
            <TaskDestinationSection
              active={destination?.section === "results"}
              className="goal-result-bar"
              label={t("任务结果", "Task results")}
            >
              <h2>{t("任务结果", "Task results")}</h2>
              {hasSavedResult(displayedResult) ? (
                <div className="goal-result-actions">
                  <a
                    className="product-button"
                    href="#formal-result"
                    onClick={(event) => {
                      event.preventDefault();
                      setOpenedResult({ value: displayedResult });
                    }}
                  >
                    {t("预览结果", "Preview result")}
                  </a>
                  <button
                    type="button"
                    className="product-button"
                    onClick={() => downloadGoalResult(displayedResult)}
                  >
                    {t("下载结果", "Download result")}
                  </button>
                </div>
              ) : (
                <>
                  <span className="product-muted" role="status">
                    {snapshot.directAnswer
                      ? t(
                          "直接回答在任务会话中。",
                          "The direct answer is in the task conversation.",
                        )
                      : snapshot.status === "pending_delivery"
                        ? t("结果保存失败", "Could not save the result")
                        : snapshot.status === "failed" ||
                            snapshot.status === "cancelled" ||
                            snapshot.status === "waiting_input" ||
                            snapshot.status === "waiting_review"
                          ? rootStatus(snapshot.status, t)
                          : t("暂无结果", "No result yet")}
                  </span>
                </>
              )}
              {hasSavedResult(displayedResult) && provenanceLabel && (
                <p className="product-muted text-xs break-all">{provenanceLabel}</p>
              )}
            </TaskDestinationSection>
          )
        }
        actionableReviewCount={reviewRead.review?.actionableReviewCount ?? 0}
        reviewHref={routeHref({ ...taskRoute, destination: { section: "review" } })}
        resultsHref={routeHref({ ...taskRoute, destination: { section: "results" } })}
      />
      {replanPlanOpen && snapshot?.taskReplan?.preview?.planVersionId && (
        <ReplanPlanDialog
          key={snapshot.taskReplan.preview.planVersionId}
          projectId={project.id}
          taskId={taskId}
          title={t("{task} · 新版完整计划", "{task} · New full plan", {
            task: snapshot.goal || detail?.title || "",
          })}
          versionId={snapshot.taskReplan.preview.planVersionId}
          stale={snapshot.taskReplan.preview.revision !== snapshot.taskReplan.revisions}
          changes={snapshot.taskReplan.preview.changes}
          onViewLatest={() => {
            setReplanPlanOpen(false);
            refresh();
          }}
          onConfirm={() => confirmReplan(snapshot.taskReplan!.preview!.planVersionId!)}
          onClose={() => {
            setReplanPlanOpen(false);
            queueMicrotask(() => replanOpener.current?.focus());
          }}
        />
      )}
      {planOpen && selectedPlanVersionId && (
        <PinnedGoalPlan
          key={selectedPlanVersionId}
          projectId={project.id}
          taskId={taskId}
          versionId={selectedPlanVersionId}
          revised={planOpen === "current"}
          onClose={() => setPlanOpen(null)}
        />
      )}
      {openedResult && (
        <ProductModal
          title={t("正式交付物", "Formal deliverable")}
          onClose={() => setOpenedResult(undefined)}
        >
          {typeof resultBody(openedResult.value) === "string" ? (
            <GoalMarkdown text={String(resultBody(openedResult.value))} />
          ) : (
            <RootGoalContent value={openedResult.value} />
          )}
        </ProductModal>
      )}
    </div>
  );
}
