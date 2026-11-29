import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createWorkbenchFilesClient } from "../files/filesClient";
import { useCopy } from "../i18n/LanguageProvider";
import { ResultPanel } from "../files/ResultPanel.tsx";
import type { ResultPanelTaskStatus } from "../files/resultPanel.ts";
import { ResourceMessage } from "../product-shell/ProductShell";
import { TaskFileList, useTaskFileActions } from "../files/TaskFileActions";
import { createTaskDetailClient } from "../workbench/task-detail/httpAdapter";
import { TaskDetailPage } from "../workbench/task-detail/TaskDetailPage";
import type { TaskDetailSnapshot } from "../workbench/task-detail/domain";
import { productClient } from "./productClient";
import type { ProductMountContext } from "./productMounts";
import { RootGoalTask } from "./RootGoalTask";
import { ManualRootConversation } from "./ManualRootConversation";
import { RootGoalReview } from "./RootGoalReview";
import { routeHref, type TaskSection } from "./productRoutes";
import { TaskSection as TaskSectionTarget } from "./TaskSection";
import { useResource } from "./useResource";

export function ManualTask({
  project,
  taskId,
  section,
  navigate,
  onClose,
  openAgents,
  openOrganization,
}: ProductMountContext & {
  taskId: string;
  section?: TaskSection;
  openAgents: () => void;
  openOrganization: (teamId: string) => void;
}) {
  const client = useMemo(() => createTaskDetailClient(project.id), [project.id]);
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
      const [tasks, version, team] = await Promise.all([
        client.tasks(signal),
        client.version(taskId, signal),
        project.teamId
          ? productClient
              .teams(signal)
              .then(({ teams }) => teams.find((entry) => entry.id === project.teamId))
          : undefined,
      ]);
      return { kind: "manual" as const, snapshot, tasks, version, team };
    },
    [client, project.teamId, taskId],
  );
  const { resource, retry } = useResource(load);
  if (resource.status !== "ready")
    return (
      <main className="product-workspace">
        <ResourceMessage resource={resource} retry={retry} />
      </main>
    );
  if (resource.value.kind === "goal") return <RootGoalTask project={project} taskId={taskId} section={section} />;
  const { tasks, version, team } = resource.value;
  const snapshot = liveSnapshot ?? resource.value.snapshot;
  const pinned = /^(.*)\/v([1-9]\d*)$/.exec(version.workflowVersionId);
  const workflow = pinned
    ? { projectId: project.id, workflowId: pinned[1]!, version: pinned[2]! }
    : undefined;
  return (
    <div className="h-[calc(100dvh-80px)] min-h-0">
      <TaskDetailPage
        projectName={project.name}
        team={{
          name: team?.name ?? project.teamId ?? "未分配团队",
          description: team?.description ?? "",
        }}
        tasks={tasks}
        selectedTaskId={taskId}
        ports={client.ports}
        readOnly
        rootConversation={(current) => (
          <ManualRootConversation key={current.taskId} project={project} snapshot={current} />
        )}
        showNavigation={false}
        refreshToken={revision}
        onSnapshot={setLiveSnapshot}
        onSelectTask={(selected) =>
          navigate({ page: "task", projectId: project.id, taskId: selected })
        }
        onBackToProject={onClose}
        onOpenAgentConnections={openAgents}
        onOpenProjectSettings={() => navigate({ page: "settings", projectId: project.id })}
        {...(project.teamId ? { onOpenOrganization: () => openOrganization(project.teamId!) } : {})}
        onDescribeGoal={() => navigate({ page: "assistant", projectId: project.id })}
        {...(workflow
          ? {
              workflowHref: routeHref({ page: "workflow", ...workflow }),
              redispatchHref: routeHref({
                page: "dispatch",
                ...workflow,
                dispatchOrigin: { version: workflow.version, taskId },
              }),
            }
          : {})}
        reviewSlot={
          <TaskSectionTarget active={section === "review"}>
            <RootGoalReview projectId={project.id} snapshot={snapshot} onChanged={refresh} />
          </TaskSectionTarget>
        }
        resultsSlot={
          <TaskSectionTarget active={section === "results"}>
            <TaskOutputs key={taskId} projectId={project.id} snapshot={snapshot} onChanged={refresh} />
          </TaskSectionTarget>
        }
      />
    </div>
  );
}

function TaskOutputs({
  projectId,
  snapshot,
  onChanged,
}: {
  projectId: string;
  snapshot: TaskDetailSnapshot;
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
      if (execution && execution.taskId !== taskId)
        throw new Error("执行结果不属于当前任务。");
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
        taskStatus: (status === "done" ? "completed" : delivery.taskStatus) as ResultPanelTaskStatus,
        execution,
      };
    },
    [files, client, projectId, taskId, status],
  );
  const { resource, retry } = useResource(load);
  const waitingForReceipt =
    status === "pending-delivery" && resource.status === "ready" &&
    resource.value.taskStatus !== "completed" && !resource.value.receipt;
  useEffect(() => {
    if (!waitingForReceipt) return;
    // The run can finish before the dispatch service writes its delivery receipt.
    const timer = window.setTimeout(retry, 1_000);
    return () => window.clearTimeout(timer);
  }, [waitingForReceipt, retry]);
  async function retrySave(deliveryId: string) {
    if (saving.current) return;
    saving.current = true;
    setRetryingSave(true);
    setFileError(undefined);
    try {
      const result = await files.retry();
      if (result.receipt && (result.receipt.projectId !== projectId || result.receipt.taskId !== taskId || result.receipt.deliveryId !== deliveryId))
        throw new Error("结果不属于当前项目任务。");
      retry();
      onChanged();
    } catch (cause) {
      setFileError(cause instanceof Error ? cause.message : "无法保存结果，请重试。");
    } finally {
      saving.current = false;
      setRetryingSave(false);
    }
  }
  const delivery = resource.status === "ready" ? resource.value : undefined;
  const materials = (snapshot.materialIds ?? []).map((materialId) =>
    delivery?.materials?.find((entry) => entry.materialId === materialId) ?? { materialId, name: materialId },
  );
  function openFile(materialId: string, download = false) {
    const file = delivery?.receipt?.files.find((entry) => entry.materialId === materialId) ??
      materials.find((entry) => entry.materialId === materialId);
    if (file) void fileActions.open(file, download);
  }
  return (
    <section className="product-card" aria-label={t("任务结果", "Task results")}>
      <h2>{t("任务结果", "Task results")}</h2>
      {resource.status !== "ready" ? (
        <ResourceMessage resource={resource} retry={retry} />
      ) : (
        <>
          <ResultPanel
            input={{ ...resource.value, stepsCompleted: status === "pending-delivery" }}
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
              <small>{t("保存于 {time}", "Saved at {time}", { time: resource.value.execution.savedAt })}</small>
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
              <dd className="whitespace-pre-wrap break-words">{materials.find((file) => file.materialId === value)?.name ?? value}</dd>
            </div>
          ))}
        </dl>
        <TaskFileList files={materials} onOpen={openFile} onDownload={(id) => openFile(id, true)} />
        {!materials.length && !Object.keys(snapshot.input ?? {}).length && (
          <p>{t("无", "None")}</p>
        )}
      </details>
    </section>
  );
}
