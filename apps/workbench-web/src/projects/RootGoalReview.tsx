import { useEffect, useState } from "react";
import { useCopy } from "../i18n/LanguageProvider";

import { ReviewDecisionForm, type ReviewDecision } from "../tasks/ReviewDecisionForm";
import { decideReview, fetchTaskReviewSnapshot } from "../tasks/workbenchReviewClient";
import type { RootGoalSnapshot } from "./rootGoalClient";

export function RootGoalReview({
  snapshot,
  onChanged,
}: {
  snapshot: Pick<RootGoalSnapshot, "taskId" | "status">;
  onChanged: () => void;
}) {
  const t = useCopy();
  const [review, setReview] = useState<Awaited<ReturnType<typeof fetchTaskReviewSnapshot>>>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    void fetchTaskReviewSnapshot("/api", snapshot.taskId, controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return;
        setReview(value);
        setError(undefined);
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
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
  if (!error && !open.length && !history.length && !awaitingReview) return null;
  return (
    <section className="product-card root-goal-section" aria-label={t("人工评审", "Human review")}>
      <h2>{t("人工评审", "Human review")}</h2>
      {error ? (
        <div role="alert">
          <p>{error}</p>
          <button className="product-button" onClick={onChanged}>
            重新读取评审
          </button>
        </div>
      ) : (
        <>
          {!open.length && awaitingReview && <p>正在同步当前评审，请刷新任务查看最新状态。</p>}
          {review &&
            open.map((record) => (
              <ReviewDecisionForm
                key={JSON.stringify([
                  snapshot.taskId,
                  record.stepId,
                  record.attempt,
                  review.currentUserId,
                ])}
                taskId={snapshot.taskId}
                stepId={record.stepId}
                steps={review.steps}
                reviews={review.reviews}
                currentUserId={review.currentUserId}
                onDecide={decide}
              />
            ))}
        </>
      )}
      {history.length > 0 && (
        <section aria-label={t("评审历史", "Review history")}>
          <h3>{t("评审历史", "Review history")}</h3>
          <ol className="root-goal-steps">
            {history.map((record) => (
              <li key={JSON.stringify([record.stepId, record.attempt])}>
                <h4>
                  {record.stepId} · #{record.attempt}
                </h4>
                <dl className="review-record">
                  <dt>状态</dt>
                  <dd>
                    {record.status === "approved"
                      ? "已通过"
                      : record.status === "returned"
                        ? "已退回"
                        : "已失效"}
                  </dd>
                  <dt>指定负责人</dt>
                  <dd>{record.assignedReviewerId}</dd>
                  <dt>实际操作人</dt>
                  <dd>{record.decidedByActorId ?? "未操作"}</dd>
                  {record.decidedAt && (
                    <>
                      <dt>处理时间</dt>
                      <dd>{record.decidedAt}</dd>
                    </>
                  )}
                  {record.reason && (
                    <>
                      <dt>退回原因</dt>
                      <dd>{record.reason}</dd>
                    </>
                  )}
                  {record.returnToStepId && (
                    <>
                      <dt>返工目标</dt>
                      <dd>{record.returnToStepId}</dd>
                    </>
                  )}
                </dl>
              </li>
            ))}
          </ol>
        </section>
      )}
    </section>
  );
}
