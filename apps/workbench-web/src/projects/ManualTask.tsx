import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createWorkbenchFilesClient } from "../files/filesClient";
import { useCopy } from "../i18n/LanguageProvider";
import { ResultPanel } from "../files/ResultPanel.tsx";
import type { ResultPanelTaskStatus } from "../files/resultPanel.ts";
import { ResourceMessage } from "../product-shell/ProductShell";
import { TaskFileList, useTaskFileActions } from "../files/TaskFileActions";
import { createTaskDetailClient } from "../workbench/task-detail/httpAdapter";
import { TaskDetailPage } from "../workbench/task-detail/TaskDetailPage";
import type { StepNode, TaskDetailSnapshot } from "../workbench/task-detail/domain";
import { ActivityRail } from "../workbench/task-detail/ActivityRail";
import { stepAttemptEvidence } from "../workbench/task-detail/attemptEvidence";
import { productClient } from "./productClient";
import type { ProductMounts, TaskMountContext } from "./productMounts";
import { projectTaskRoute, useProjectTasks } from "./useProjectTasks";
import { TaskDestinationSection } from "./TaskDestinationSection";
import { RootGoalTask } from "./RootGoalTask";
import { StepDetails } from "./RootGoalStepDetails";
import { ProjectChat } from "./ProjectChat";
import { ManualRootConversation } from "./ManualRootConversation";
import { RootGoalReview, useTaskReview } from "./RootGoalReview";
import { routeHref } from "./productRoutes";
import { useResource } from "./useResource";

import { taskListStatus } from "./taskDetailProjection";

export function ManualTask({
  project,
  taskId,
  navigate,
  onClose,
  destination,
  openAgents,
  openOrganization,
  loadProjectActivity,
}: TaskMountContext & {
  openAgents: () => void;
  openOrganization: (teamId: string) => void;
  loadProjectActivity?: ProductMounts["loadProjectActivity"];
}) {
  const t = useCopy();
  const client = useMemo(() => createTaskDetailClient(project.id), [project.id]);
  const activity = useProjectTasks(project.id, loadProjectActivity);
  const [liveSnapshot, setLiveSnapshot] = useState<TaskDetailSnapshot>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const load = useCallback(
    async (signal: AbortSignal) => {
      let snapshot: TaskDetailSnapshot;
      try {
        snapshot = await client.snapshot(taskId, signal);
      } catch (cause) {
        if (!(cause && typeof cause === "object" && "status" in cause && cause.status === 404))
          throw cause;
        return { kind: "goal" as const };
      }
      const version = await client.version(taskId, signal);
      const team = version.teamId
        ? await productClient.teams(signal).then(
            ({ teams }) => teams.find((entry) => entry.id === version.teamId),
            () => undefined,
          )
        : undefined;
      return { kind: "manual" as const, snapshot, version, team };
    },
    [client, taskId],
  );
  const { resource, retry } = useResource(load);
  const manual =
    resource.status === "ready" && resource.value.kind === "manual" ? resource.value : undefined;
  const reviewRead = useTaskReview(manual && (liveSnapshot ?? manual.snapshot));
  if (resource.status !== "ready")
    return (
      <main className="product-workspace">
        <ResourceMessage resource={resource} retry={retry} />
      </main>
    );
  if (!manual)
    return (
      <RootGoalTask
        project={project}
        taskId={taskId}
        destination={destination}
        openAgents={openAgents}
        navigate={navigate}
        openOrganization={openOrganization}
        projectActivity={activity}
      />
    );
  const { version, team } = manual;
  const snapshot = liveSnapshot ?? manual.snapshot;
  const projectTasks = activity.resource.status === "ready" ? activity.resource.value.tasks : [];
  const tasks = projectTasks.map((entry) => ({
    taskId: entry.id,
    title: entry.title,
    status: taskListStatus(entry),
  }));
  if (!tasks.some((entry) => entry.taskId === taskId)) tasks.unshift(snapshot);
  return (
    <div className="h-[calc(100dvh-80px)] min-h-0">
      <TaskDetailPage
        projectName={project.name}
        team={{
          name: team?.name ?? version.teamId ?? t("未分配团队", "No team assigned"),
          description: team?.description ?? "",
        }}
        tasks={tasks}
        selectedTaskId={taskId}
        stepDestination={destination?.section === "step" ? destination : undefined}
        ports={client.ports}
        readOnly
        renderManualStepDetails={({ step, snapshot, close, select, retryActivity }) => (
          <ManualStepDetails
            key={JSON.stringify([snapshot.taskId, step.id, step.attempt])}
            step={step}
            snapshot={snapshot}
            readStepDetails={client.stepDetails}
            close={close}
            select={select}
            retryActivity={retryActivity}
          />
        )}
        rootConversation={
          <ManualRootConversation key={taskId} project={project} snapshot={snapshot} />
        }
        showNavigation={false}
        refreshToken={revision}
        onSnapshot={setLiveSnapshot}
        onSelectTask={(selected) => {
          const entry = projectTasks.find((task) => task.id === selected);
          if (entry && selected !== taskId) navigate(projectTaskRoute(project.id, entry));
        }}
        taskListNotice={<ResourceMessage resource={activity.resource} retry={activity.retry} />}
        onBackToProject={onClose}
        onOpenAgentConnections={openAgents}
        onOpenProjectSettings={() => navigate({ page: "settings", projectId: project.id })}
        {...(version.teamId ? { onOpenOrganization: () => openOrganization(version.teamId) } : {})}
        projectChat={
          <ProjectChat
            task={{ taskId, taskKind: "manual" }}
            taskTitle={snapshot.title}
            onNewTask={() =>
              navigate({ page: "project", projectId: project.id, section: "assistant" })
            }
          />
        }
        reviewSlot={
          <RootGoalReview
            projectId={project.id}
            snapshot={snapshot}
            reviewRead={reviewRead}
            onChanged={refresh}
            destination={destination?.section === "review" ? destination : undefined}
          />
        }
        actionableReviewCount={reviewRead.review?.actionableReviewCount ?? 0}
        reviewHref={routeHref({
          page: "task",
          projectId: project.id,
          taskId,
          destination: { section: "review" },
        })}
        resultsHref={routeHref({
          page: "task",
          projectId: project.id,
          taskId,
          destination: { section: "results" },
        })}
        resultsSlot={
          <TaskOutputs
            key={taskId}
            projectId={project.id}
            snapshot={snapshot}
            active={destination?.section === "results"}
            onChanged={refresh}
          />
        }
      />
    </div>
  );
}

function ManualStepDetails({
  step,
  snapshot,
  readStepDetails,
  close,
  select,
  retryActivity,
}: {
  step: StepNode;
  snapshot: TaskDetailSnapshot;
  readStepDetails: ReturnType<typeof createTaskDetailClient>["stepDetails"];
  close: () => void;
  select: (stepId: string) => void;
  retryActivity: () => void;
}) {
  const t = useCopy();
  const { taskId, conversations } = snapshot;
  const { id, attempt } = step;
  const hasThread = conversations.some(
    ({ scope }) => scope.kind === "step-thread" && scope.stepId === id,
  );
  const readDetails = useCallback(
    (signal: AbortSignal) =>
      attempt !== undefined || hasThread
        ? readStepDetails(taskId, id, attempt, signal)
        : Promise.resolve(undefined),
    [readStepDetails, taskId, id, attempt, hasThread],
  );
  const { resource, retry } = useResource(readDetails);
  const details = resource.status === "ready" ? resource.value : undefined;
  return (
    <StepDetails
      title={step.title}
      attempt={step.attempt}
      byline={step.agentName || t("团队岗位", "Team role")}
      input={details?.input?.text}
      inputNotice={
        <>
          <ResourceMessage
            resource={
              details?.historyError ? { status: "failed", message: details.historyError } : resource
            }
            retry={retry}
          />
          {details?.input?.textTruncated && (
            <p className="mt-1 text-xs text-[#9AA8BC]">{t("记录已截断", "Record truncated")}</p>
          )}
        </>
      }
      output={details?.output}
      failed={step.status === "failed" || details?.failureSummary !== undefined}
      message={details?.failureSummary}
      onClose={close}
      activity={
        <ManualStepActivity
          step={step}
          snapshot={snapshot}
          close={close}
          select={select}
          retryActivity={retryActivity}
        />
      }
    />
  );
}

function ManualStepActivity({
  step,
  snapshot,
  close,
  select,
  retryActivity,
}: {
  step: StepNode;
  snapshot: TaskDetailSnapshot;
  close: () => void;
  select: (stepId: string) => void;
  retryActivity: () => void;
}) {
  const evidence = stepAttemptEvidence(snapshot, step.id, step.attempt);
  return (
    <ActivityRail
      activities={evidence.current?.activities ?? []}
      agentTrail={evidence.current?.agentTrail}
      attemptDetails={evidence}
      stepIds={new Set([step.id])}
      focusedStepId={null}
      onJumpToStep={select}
      onClearStepFocus={close}
      onRetryAgentTrail={retryActivity}
    />
  );
}

function TaskOutputs({
  projectId,
  snapshot,
  active,
  onChanged,
}: {
  projectId: string;
  snapshot: TaskDetailSnapshot;
  active: boolean;
  onChanged: () => void;
}) {
  const { taskId, status } = snapshot;
  const files = useMemo(() => createWorkbenchFilesClient(projectId, taskId), [projectId, taskId]);
  const client = useMemo(() => createTaskDetailClient(projectId), [projectId]);
  const t = useCopy();
  const [fileError, setFileError] = useState<string>();
  const [retryingSave, setRetryingSave] = useState(false);
  const saving = useRef(false);
  const fileActions = useTaskFileActions(projectId, taskId);
  const load = useCallback(
    async (signal: AbortSignal) => {
      const delivery = await files.result(signal);
      const execution = delivery.receipt ? null : await client.result(taskId, signal);
      if (
        delivery.receipt &&
        (delivery.receipt.projectId !== projectId || delivery.receipt.taskId !== taskId)
      )
        throw new Error("结果不属于当前项目任务。");
      if (execution && execution.taskId !== taskId) throw new Error("执行结果不属于当前任务。");
      const statuses: readonly string[] = [
        "running",
        "awaiting-review",
        "awaiting-rework",
        "pending",
        "registered",
        "launched",
        "completed",
        "failed",
        "cancelled",
      ];
      if (!statuses.includes(delivery.taskStatus))
        throw new Error("结果状态无法识别，请重新读取。");
      return {
        ...delivery,
        taskStatus: (status === "done"
          ? "completed"
          : delivery.taskStatus) as ResultPanelTaskStatus,
        execution,
      };
    },
    [files, client, projectId, taskId, status],
  );
  const { resource, retry } = useResource(load);
  const waitingForReceipt =
    status === "pending-delivery" &&
    resource.status === "ready" &&
    resource.value.taskStatus !== "completed" &&
    !resource.value.receipt;
  useEffect(() => {
    if (!waitingForReceipt) return;
    // The run can finish before the dispatch service writes its delivery receipt.
    const timer = window.setTimeout(retry, 1_000);
    return () => window.clearTimeout(timer);
  }, [waitingForReceipt, retry]);
  async function retrySave(deliveryId?: string) {
    if (saving.current) return;
    saving.current = true;
    setRetryingSave(true);
    setFileError(undefined);
    try {
      const result = await files.retry();
      if (
        result.receipt &&
        (result.receipt.projectId !== projectId ||
          result.receipt.taskId !== taskId ||
          (deliveryId !== undefined && result.receipt.deliveryId !== deliveryId))
      )
        throw new Error("结果不属于当前项目任务。");
      retry();
      onChanged();
    } catch (cause) {
      setFileError(
        cause instanceof Error
          ? cause.message
          : t("无法保存结果，请重试。", "Could not save results. Try again."),
      );
    } finally {
      saving.current = false;
      setRetryingSave(false);
    }
  }
  const delivery = resource.status === "ready" ? resource.value : undefined;
  const materials = (snapshot.materialIds ?? []).map(
    (materialId) =>
      delivery?.materials?.find((entry) => entry.materialId === materialId) ?? {
        materialId,
        name: materialId,
      },
  );
  function openFile(materialId: string, download = false) {
    const file =
      delivery?.receipt?.files.find((entry) => entry.materialId === materialId) ??
      materials.find((entry) => entry.materialId === materialId);
    if (file) void fileActions.open(file, download);
  }
  return (
    <TaskDestinationSection
      active={active}
      className="product-card"
      label={t("任务结果", "Task results")}
    >
      <h2>{t("任务结果", "Task results")}</h2>
      {status === "done" && resource.status === "failed" && <p>{t("已完成", "Completed")}</p>}
      {resource.status !== "ready" ? (
        <ResourceMessage resource={resource} retry={retry} />
      ) : (
        <>
          <ResultPanel
            input={{
              ...resource.value,
              taskStatus: status === "paused" ? "paused" : resource.value.taskStatus,
              stepsCompleted: status === "pending-delivery",
            }}
            onRetryRead={retry}
            onRetrySave={(id) => void retrySave(id)}
            retryingSave={retryingSave}
            onOpenFile={(id) => void openFile(id)}
            onDownloadFile={(id) => void openFile(id, true)}
          />
          {resource.value.execution && !resource.value.receipt && (
            <section aria-label={t("执行结果（只读）", "Execution result (read-only)")}>
              <h3>{resource.value.execution.summary}</h3>
              <p className="whitespace-pre-wrap">{resource.value.execution.text}</p>
              <small>
                {t("保存于 {time}", "Saved at {time}", { time: resource.value.execution.savedAt })}
              </small>
            </section>
          )}
        </>
      )}
      {fileError && <p role="alert">{fileError}</p>}
      {fileActions.feedback}
      <details>
        <summary>{t("本次派发材料", "Original dispatch materials")}</summary>
        <dl className="root-goal-fields">
          {Object.entries(snapshot.input ?? {}).map(([field, value]) => (
            <div key={field}>
              <dt>{field}</dt>
              <dd className="whitespace-pre-wrap break-words">
                {materials.find((file) => file.materialId === value)?.name ?? value}
              </dd>
            </div>
          ))}
        </dl>
        <TaskFileList files={materials} onOpen={openFile} onDownload={(id) => openFile(id, true)} />
        {!materials.length && !Object.keys(snapshot.input ?? {}).length && <p>{t("无", "None")}</p>}
      </details>
    </TaskDestinationSection>
  );
}
