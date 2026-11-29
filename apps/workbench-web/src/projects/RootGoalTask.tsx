import { useEffect, useState } from "react";
import * as Effect from "effect/Effect";

import { workbenchFetch } from "../http";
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
import { routeHref } from "./productRoutes";
import "./rootGoal.css";

function GoalMaterialLinks({
  projectId,
  taskId,
  materialIds,
}: {
  projectId: string;
  taskId: string;
  materialIds: readonly string[] | undefined;
}) {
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
    <ul aria-label="已提交附件">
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

export function RootGoalTask({ project, taskId }: { project: Project; taskId: string }) {
  const [snapshot, setSnapshot] = useState<RootGoalSnapshot>();
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [settledRevision, setSettledRevision] = useState(-1);
  const [openedResult, setOpenedResult] = useState<{ value: unknown }>();
  const [selectedStepId, setSelectedStepId] = useState<string>();
  const selectedIndex =
    snapshot?.steps.findIndex(
      (step, index) => String(step.stepId ?? step.id ?? index) === selectedStepId,
    ) ?? -1;
  const selectedStep = snapshot?.steps[selectedIndex];
  function refresh() {
    setRevision((value) => value + 1);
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
          isRootSuccess(value.status) && hasSavedResult(value.result) && !value.replyPending;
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
  return (
    <main className="product-workspace root-goal-page">
      <div className="product-title-row">
        <h1>任务详情 · {project.name}</h1>
        <div className="product-actions">
          <a
            className="product-button"
            href={routeHref({ page: "project", projectId: project.id })}
          >
            返回项目
          </a>
          <button
            className="product-button"
            onClick={refresh}
            disabled={settledRevision !== revision}
          >
            刷新任务
          </button>
        </div>
      </div>
      <p className="product-muted">任务 {taskId} · 仅与根节点对话，子任务进度只读。</p>
      {error && (
        <div className="product-error" role="alert">
          <p>{error}</p>
          <button className="product-button" onClick={refresh}>
            重新读取任务
          </button>
        </div>
      )}
      {!snapshot && !error && <p role="status">正在读取任务…</p>}
      {snapshot && (
        <>
          <section className="product-card root-goal-section root-goal-summary">
            <h2>原始目标</h2>
            <p className="root-goal-copy">{snapshot.goal}</p>
            <p className="product-badge" role="status" aria-label="任务状态">
              {isRootSuccess(snapshot.status)
                ? hasSavedResult(snapshot.result)
                  ? "已完成"
                  : "待保存正式结果"
                : rootStatus(snapshot.status)}
            </p>
            <p className="product-muted">进度从服务端自动更新；子任务完成不等于团队正式交付。</p>
          </section>
          <div className="product-detail-grid">
            <div className="root-goal-section">
              <section className="product-card root-goal-section" aria-label="根节点会话">
                <h2>根节点会话</h2>
                {snapshot.conversation?.length ? (
                  <ol className="root-goal-steps" aria-label="根节点与用户对话历史">
                    {snapshot.conversation.map((entry) => (
                      <li key={entry.id}>
                        <p className="product-muted">
                          {entry.role === "user"
                            ? "用户"
                            : entry.id.startsWith("rejected/") && entry.actorId === "workbench"
                              ? "工作台"
                              : "根节点"}{" "}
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
                  <p>根节点尚未回复。可以补充材料，或刷新查看进展。</p>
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
                <p className="product-muted">
                  缺材料、岗位不可执行、分支失败或保存失败时，请在下方向根节点补充信息或请求恢复当前任务，复用仍有效的产出。人工评审须由指定评审人在评审面板处理，对话消息不能代替评审记录。
                </p>
              </section>
              {!error && <RootGoalComposer project={project} taskId={taskId} onSent={refresh} />}
              <RootGoalReview snapshot={snapshot} onChanged={refresh} />
            </div>
            <section
              className="product-card root-goal-section root-goal-progress"
              aria-label="子任务进度（只读）"
            >
              <h2>子任务进度（只读）</h2>
              <p className="product-muted">
                执行岗位、输入、依赖、尝试和产出由根节点安排。这里不提供对岗位或内部线程的续聊入口。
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
                        selectedStep.title ?? selectedStep.name ?? `子任务 ${selectedIndex + 1}`,
                      )}
                      step={selectedStep}
                      onClose={() => setSelectedStepId(undefined)}
                      onSelectStep={setSelectedStepId}
                    />
                  )}
                  <details>
                    <summary>查看子任务输入、依赖与产出</summary>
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
                  根节点尚未派发子任务。目标已归当前任务，可在原会话补充信息，无需重新提交目标。
                </p>
              )}
            </section>
          </div>
          <section
            className="product-card root-goal-section root-goal-result"
            aria-label="任务结果"
          >
            <h2>任务结果</h2>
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
                  打开正式交付物
                </a>
              </>
            ) : (
              <p>
                尚无已保存的正式交付物。根节点须收齐必要子任务的有效产出、通过适用必审并保存正式结果，任务才能完成。可向根节点询问具体缺项或请求重试保存，无需重跑有效分支。
              </p>
            )}
          </section>
        </>
      )}
      {openedResult && (
        <ProductModal title="正式交付物" onClose={() => setOpenedResult(undefined)}>
          <RootGoalContent value={openedResult.value} />
        </ProductModal>
      )}
    </main>
  );
}
