import { useCallback, useEffect, useState } from "react";
import { TaskFileList, useTaskFileActions } from "../files/TaskFileActions";
import type { WorkbenchReviewRecord } from "../../../../packages/workbench-core/src/tasks/workbenchReviewMemoryStore";
import { useCopy } from "../i18n/LanguageProvider";

import { ReviewDecisionForm, type ReviewDecision } from "../tasks/ReviewDecisionForm";
import {
  decideReview,
  fetchManualReviewOutput,
  fetchTaskReviewSnapshot,
} from "../tasks/workbenchReviewClient";
import { isGoalHandoff, RootGoalEvidence } from "./RootGoalEvidence";
import type { RootGoalSnapshot } from "./rootGoalClient";
import { routeHref, type TaskDestination } from "./productRoutes";
import { TaskDestinationSection } from "./TaskDestinationSection";
import { useResource } from "./useResource";
import { ResourceMessage } from "../product-shell/ProductShell";

type ReviewTaskSnapshot = Pick<RootGoalSnapshot, "taskId" | "status"> &
  Partial<Pick<RootGoalSnapshot, "steps">>;

function PendingReview({
  projectId,
  snapshot,
  record,
  review,
  onDecide,
}: {
  projectId: string;
  snapshot: ReviewTaskSnapshot;
  record: WorkbenchReviewRecord;
  review: Awaited<ReturnType<typeof fetchTaskReviewSnapshot>>;
  onDecide: (input: ReviewDecision) => Promise<void>;
}) {
  const t = useCopy();
  const { stepId, attempt } = record;
  const { taskId, steps } = snapshot;
  const isGoal = steps !== undefined;
  const load = useCallback(
    (signal: AbortSignal) =>
      isGoal
        ? Promise.resolve(null)
        : fetchManualReviewOutput(projectId, taskId, stepId, attempt, signal),
    [projectId, taskId, stepId, attempt, isGoal],
  );
  const fileActions = useTaskFileActions(projectId, taskId);
  const { resource, retry } = useResource(load);
  useEffect(() => {
    if (resource.status !== "ready" || resource.value !== null || isGoal || !review.canOperate)
      return;
    // The durable review can open just before the workflow persists its question.
    const timer = window.setTimeout(retry, 1_000);
    return () => window.clearTimeout(timer);
  }, [resource, retry, isGoal, review.canOperate]);
  const output = resource.status === "ready" ? resource.value : undefined;
  const goalOutputs =
    steps &&
    Object.entries(record.outputAttempts ?? {}).map(([id, number]) =>
      steps.find(
        (step) => step.id === id && step.attempt === number && typeof step.output === "string",
      ),
    );
  const ready = goalOutputs
    ? goalOutputs.length > 0 && goalOutputs.every(Boolean)
    : Boolean(output);
  const files = output?.files ?? [];
  function openFile(id: string, download = false) {
    const file = files.find((entry) => entry.materialId === id);
    if (file) void fileActions.open(file, download);
  }
  return (
    <ReviewDecisionForm
      taskId={taskId}
      stepId={stepId}
      steps={review.steps}
      reviews={review.reviews}
      currentUserId={review.currentUserId}
      onDecide={onDecide}
      readOnly={!review.canOperate}
      outputReady={ready}
      output={
        <section aria-label={t("待审产出", "Output awaiting review")}>
          <h4>{t("待审产出", "Output awaiting review")}</h4>
          {ready ? (
            <>
              {goalOutputs?.map(
                (step) =>
                  step && (
                    <div key={`${String(step.id)}/${String(step.attempt)}`}>
                      <h5>
                        {String(step.id)} · #{String(step.attempt)}
                      </h5>
                      <p className="whitespace-pre-wrap break-words">{String(step.output)}</p>
                      {isGoalHandoff(step.handoff) && step.handoff.evidence.length > 0 && (
                        <RootGoalEvidence
                          projectId={projectId}
                          taskId={taskId}
                          stepId={String(step.id)}
                          handoff={step.handoff}
                        />
                      )}
                    </div>
                  ),
              )}
              {output?.text && <p className="whitespace-pre-wrap break-words">{output.text}</p>}
              <TaskFileList
                files={files}
                onOpen={openFile}
                onDownload={(id) => openFile(id, true)}
              />
              {fileActions.feedback}
            </>
          ) : !steps && resource.status === "failed" ? (
            <ResourceMessage resource={resource} retry={retry} />
          ) : resource.status === "ready" && !review.canOperate ? (
            <p>{t("尚无产出", "No output yet")}</p>
          ) : (
            <p role="status">{t("正在同步待审产出…", "Waiting for review output…")}</p>
          )}
        </section>
      }
    />
  );
}

export function useTaskReview(snapshot: ReviewTaskSnapshot | undefined) {
  const [review, setReview] = useState<Awaited<ReturnType<typeof fetchTaskReviewSnapshot>>>();
  const [error, setError] = useState<string>();
  const [readComplete, setReadComplete] = useState(false);
  useEffect(() => {
    if (!snapshot) return;
    const controller = new AbortController();
    void fetchTaskReviewSnapshot("/api", snapshot.taskId, controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return;
        setReadComplete(true);
        setReview(value);
        setError(undefined);
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        setReadComplete(true);
        if (
          cause &&
          typeof cause === "object" &&
          "code" in cause &&
          cause.code === "unknown_task"
        ) {
          setReview(undefined);
          setError(undefined);
        } else setError(cause instanceof Error ? cause.message : "无法读取评审，请重试。");
      },
    );
    return () => controller.abort();
  }, [snapshot]);
  return { review, error, readComplete };
}

export function RootGoalReview({
  projectId,
  snapshot,
  reviewRead: { review, error, readComplete },
  onChanged,
  destination,
}: {
  projectId: string;
  snapshot: ReviewTaskSnapshot;
  reviewRead: ReturnType<typeof useTaskReview>;
  onChanged: () => void;
  destination?: Extract<TaskDestination, { section: "review" }> | undefined;
}) {
  const t = useCopy();

  async function decide(input: ReviewDecision) {
    try {
      await decideReview("/api", { ...input, taskId: snapshot.taskId });
    } finally {
      onChanged();
    }
  }

  const open =
    review?.reviews.filter(
      (record) =>
        record.status === "open" &&
        review.steps.some(
          (step) =>
            step.stepId === record.stepId &&
            step.status === "waitingReview" &&
            step.attempt === record.attempt,
        ),
    ) ?? [];
  const history = review?.reviews.filter((record) => record.status !== "open") ?? [];
  const awaitingReview =
    snapshot.status === "waiting_review" || snapshot.status === "awaiting-review";
  if (!destination && !error && !open.length && !history.length && !awaitingReview) return null;
  const target = destination?.stepId
    ? [...open, ...history].find(
        (record) =>
          record.stepId === destination.stepId &&
          (destination.attempt === undefined || record.attempt === destination.attempt),
      )
    : undefined;
  return (
    <TaskDestinationSection
      active={Boolean(destination && !target && readComplete)}
      className="product-card root-goal-section"
      label={t("人工评审", "Human review")}
    >
      <h2>{t("人工评审", "Human review")}</h2>
      {error ? (
        <div role="alert">
          <p>{error}</p>
          <button className="product-button" onClick={onChanged}>
            {t("重试读取", "Retry loading")}
          </button>
        </div>
      ) : (
        <>
          {destination?.stepId && readComplete && !target && (
            <p role="status">
              {t("找不到此评审尝试。", "This review attempt could not be found.")}
            </p>
          )}
          {!open.length && awaitingReview && (
            <p role="status">{t("正在同步待审产出…", "Waiting for review output…")}</p>
          )}
          {!open.length &&
            destination &&
            readComplete &&
            !awaitingReview &&
            !destination.stepId && <p>{t("暂无待处理评审。", "No pending reviews.")}</p>}
          {review &&
            open.map((record) => (
              <TaskDestinationSection
                active={record === target}
                label={t("评审 {step} · 尝试 {attempt}", "Review {step} · Attempt {attempt}", {
                  step: record.stepId,
                  attempt: record.attempt,
                })}
                key={JSON.stringify([
                  snapshot.taskId,
                  record.stepId,
                  record.attempt,
                  review.currentUserId,
                ])}
              >
                <PendingReview
                  projectId={projectId}
                  snapshot={snapshot}
                  record={record}
                  review={review}
                  onDecide={decide}
                />
              </TaskDestinationSection>
            ))}
        </>
      )}
      {history.length > 0 && (
        <section aria-label={t("评审历史", "Review history")}>
          <h3>{t("评审历史", "Review history")}</h3>
          <ol className="root-goal-steps">
            {history.map((record) => (
              <li key={JSON.stringify([record.stepId, record.attempt])}>
                <TaskDestinationSection
                  active={record === target}
                  label={t("评审 {step} · 尝试 {attempt}", "Review {step} · Attempt {attempt}", {
                    step: record.stepId,
                    attempt: record.attempt,
                  })}
                >
                  <h4>
                    {record.stepId} · #{record.attempt}
                  </h4>
                  <dl className="review-record">
                    <dt>{t("状态", "Status")}</dt>
                    <dd>
                      {record.status === "approved"
                        ? t("已通过", "Approved")
                        : record.status === "returned"
                          ? t("已退回", "Returned")
                          : t("已失效", "Invalidated")}
                    </dd>
                    <dt>{t("指定负责人", "Assigned reviewer")}</dt>
                    <dd>{record.assignedReviewerId}</dd>
                    <dt>{t("实际操作人", "Decided by")}</dt>
                    <dd>{record.decidedByActorId ?? t("未操作", "No decision")}</dd>
                    {record.decidedAt && (
                      <>
                        <dt>{t("处理时间", "Decision time")}</dt>
                        <dd>{record.decidedAt}</dd>
                      </>
                    )}
                    {record.reason && (
                      <>
                        <dt>{t("退回原因", "Reason for return")}</dt>
                        <dd>{record.reason}</dd>
                      </>
                    )}
                    {record.returnToStepId && (
                      <>
                        <dt>{t("返工目标", "Rework target")}</dt>
                        <dd>{record.returnToStepId}</dd>
                      </>
                    )}
                  </dl>
                  {snapshot.steps &&
                    Object.entries(record.outputAttempts ?? {}).map(([stepId, attempt]) => (
                      <a
                        key={stepId}
                        className="product-button"
                        href={routeHref({
                          page: "goal-task",
                          projectId,
                          taskId: snapshot.taskId,
                          destination: { section: "step", stepId, attempt },
                        })}
                      >
                        {t("查看 {step} · 第 {attempt} 次尝试", "View {step} · Attempt {attempt}", {
                          step: stepId,
                          attempt,
                        })}
                      </a>
                    ))}
                </TaskDestinationSection>
              </li>
            ))}
          </ol>
        </section>
      )}
    </TaskDestinationSection>
  );
}
