import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Effect from "effect/Effect";

import { createWorkbenchFilesClient } from "../files/filesClient";
import { useCopy } from "../i18n/LanguageProvider";
import { ResultPanel } from "../files/ResultPanel.tsx";
import type { ResultPanelTaskStatus } from "../files/resultPanel.ts";
import { workbenchFetch } from "../http";
import { ResourceMessage } from "../product-shell/ProductShell";
import { ProductModal } from "../product-shell/ProductModal";
import { createTaskDetailClient } from "../workbench/task-detail/httpAdapter";
import { TaskDetailPage } from "../workbench/task-detail/TaskDetailPage";
import type { TaskDetailSnapshot } from "../workbench/task-detail/domain";
import { productClient, readResponse } from "./productClient";
import type { ProductMountContext } from "./productMounts";
import { RootGoalTask } from "./RootGoalTask";
import { ManualRootConversation } from "./ManualRootConversation";
import { RootGoalReview } from "./RootGoalReview";
import { routeHref } from "./productRoutes";
import { useResource } from "./useResource";

export function ManualTask({
  project,
  taskId,
  navigate,
  onClose,
  openAgents,
  openOrganization,
}: ProductMountContext & {
  taskId: string;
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
  if (resource.value.kind === "goal") return <RootGoalTask project={project} taskId={taskId} />;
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
        reviewSlot={<RootGoalReview snapshot={snapshot} onChanged={refresh} />}
        resultsSlot={
          <TaskOutputs
            key={taskId}
            projectId={project.id}
            snapshot={snapshot}
            onChanged={refresh}
          />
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
  const files = useMemo(
    () => createWorkbenchFilesClient(projectId, snapshot.taskId),
    [projectId, snapshot.taskId],
  );
  const client = useMemo(() => createTaskDetailClient(projectId), [projectId]);
  const t = useCopy();
  const [fileError, setFileError] = useState<string>();
  const [retryingSave, setRetryingSave] = useState(false);
  const saving = useRef(false);
  const [preview, setPreview] = useState<{
    name: string;
    text?: string;
    url?: string;
    kind: "text" | "image" | "pdf" | "unsupported";
  }>();
  const previewUrl = preview?.url;
  useEffect(
    () => () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    },
    [previewUrl],
  );
  const load = useCallback(
    async (signal: AbortSignal) => {
      const [delivery, execution] = await Promise.all([
        files.result(),
        client.result(snapshot.taskId, signal),
      ]);
      if (
        delivery.receipt &&
        (delivery.receipt.projectId !== projectId || delivery.receipt.taskId !== snapshot.taskId)
      )
        throw new Error("结果不属于当前项目任务。");
      if (execution && execution.taskId !== snapshot.taskId)
        throw new Error("执行结果不属于当前任务。");
      const statuses: readonly string[] = [
        "running",
        "awaiting-review",
        "awaiting-rework",
        "pending",
        "completed",
        "failed",
        "cancelled",
      ];
      if (!statuses.includes(delivery.taskStatus))
        throw new Error("结果状态无法识别，请重新读取。");
      return { ...delivery, taskStatus: delivery.taskStatus as ResultPanelTaskStatus, execution };
    },
    [files, client, projectId, snapshot],
  );
  const { resource, retry } = useResource(load);
  async function retrySave() {
    if (saving.current) return;
    saving.current = true;
    setRetryingSave(true);
    setFileError(undefined);
    try {
      await files.retry();
      retry();
      onChanged();
    } catch (cause) {
      setFileError(cause instanceof Error ? cause.message : "无法保存结果，请重试。");
    } finally {
      saving.current = false;
      setRetryingSave(false);
    }
  }
  async function openFile(materialId: string, download = false) {
    const receipt = resource.status === "ready" ? resource.value.receipt : undefined;
    const file = receipt?.files.find((entry) => entry.materialId === materialId);
    if (!file) return;
    setFileError(undefined);
    try {
      const response = await workbenchFetch(files.fileUrl(materialId, download), {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!response.ok) await readResponse(response);
      const blob = await response.blob();
      if (!download) {
        if (/^text\//.test(file.mimeType) && blob.size <= 1_048_576)
          setPreview({ name: file.name, kind: "text", text: await blob.text() });
        else if (["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.mimeType))
          setPreview({
            name: file.name,
            kind: "image",
            url: URL.createObjectURL(new Blob([blob], { type: file.mimeType })),
          });
        else if (file.mimeType === "application/pdf")
          setPreview({
            name: file.name,
            kind: "pdf",
            url: URL.createObjectURL(new Blob([blob], { type: file.mimeType })),
          });
        else setPreview({ name: file.name, kind: "unsupported" });
        return;
      }
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = file.name;
      anchor.click();
      void Effect.runPromise(Effect.sleep("1 second")).then(() => URL.revokeObjectURL(url));
    } catch (cause) {
      setFileError(cause instanceof Error ? cause.message : "无法读取文件。");
    }
  }
  return (
    <section className="product-card" aria-label={t("任务结果", "Task results")}>
      <h2>{t("任务结果", "Task results")}</h2>
      {snapshot.status === "done" && <p>执行已完成。结果读取失败不会改变任务状态。</p>}
      {resource.status !== "ready" ? (
        <ResourceMessage resource={resource} retry={retry} />
      ) : (
        <>
          <ResultPanel
            input={{ ...resource.value, stepsCompleted: snapshot.status === "done" }}
            onRetryRead={retry}
            onRetrySave={() => void retrySave()}
            retryingSave={retryingSave}
            onOpenFile={(id) => void openFile(id)}
            onDownloadFile={(id) => void openFile(id, true)}
          />
          {resource.value.execution && (
            <section aria-label={t("执行结果（只读）", "Execution result (read-only)")}>
              <h3>{resource.value.execution.summary}</h3>
              <p className="whitespace-pre-wrap">{resource.value.execution.text}</p>
              <small>保存于 {resource.value.execution.savedAt}</small>
            </section>
          )}
        </>
      )}
      {fileError && <p role="alert">{fileError}</p>}
      {preview && (
        <ProductModal title={preview.name} onClose={() => setPreview(undefined)}>
          {preview.kind === "text" ? (
            <pre className="whitespace-pre-wrap break-words">{preview.text}</pre>
          ) : preview.kind === "image" ? (
            <img src={preview.url} alt={preview.name} className="max-w-full" />
          ) : preview.kind === "pdf" ? (
            <iframe title={preview.name} src={preview.url} sandbox="" className="h-[65vh] w-full" />
          ) : (
            <p>此文件暂不支持预览，请下载后打开。</p>
          )}
          <p className="product-muted">只读预览，原始文件保持不变。</p>
        </ProductModal>
      )}
    </section>
  );
}
