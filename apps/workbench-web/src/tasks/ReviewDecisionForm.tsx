import { useId, useRef, useState, type ReactNode } from "react";
import { useCopy } from "../i18n/LanguageProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { WorkbenchReviewRecord, WorkbenchStepConsumption } from "@t3tools/contracts";
import { affectedDownstream, findOpenReview, statusLabel } from "./workbenchReviewUi.logic";
import type { ReviewDiagramStep } from "./workbenchReviewUi.logic";
import "./workbenchReview.css";

export interface ReviewDecision {
  stepId: string;
  attempt: number;
  requestId: string;
  decision: "approve" | "return";
  reason: string;
  returnToStepId?: string;
}

export type ReviewActionError = { code: string; message: string };

interface ReviewDecisionFormProps {
  taskId: string;
  stepId?: string;
  steps: readonly ReviewDiagramStep[];
  reviews: readonly WorkbenchReviewRecord[];
  consumedOutputs?: Readonly<Record<string, WorkbenchStepConsumption>> | undefined;
  consumptionRecording?: boolean | undefined;
  currentUserId: string;
  onDecide: (input: ReviewDecision) => Promise<void>;
  output?: ReactNode;
  outputReady?: boolean;
  readOnly?: boolean;
}

export function ReviewDecisionForm(props: ReviewDecisionFormProps) {
  const reviewStep = props.stepId
    ? props.steps.find((step) => step.stepId === props.stepId)
    : (props.steps.find((step) => step.status === "waitingReview") ??
      props.steps.find((step) => step.reviewerId !== undefined));
  const openReview = reviewStep
    ? findOpenReview(props.reviews, reviewStep.stepId, reviewStep.attempt)
    : undefined;
  return (
    <ReviewDecisionFields
      key={JSON.stringify([
        props.taskId,
        reviewStep?.stepId,
        openReview?.attempt,
        props.currentUserId,
      ])}
      {...props}
      reviewStep={reviewStep}
    />
  );
}

function ReviewDecisionFields(
  props: ReviewDecisionFormProps & { reviewStep: ReviewDiagramStep | undefined },
) {
  const t = useCopy();
  const { reviewStep } = props;
  const openReview = reviewStep
    ? findOpenReview(props.reviews, reviewStep.stepId, reviewStep.attempt)
    : undefined;
  const [reason, setReason] = useState("");
  const [target, setTarget] = useState("");
  const [error, setError] = useState<ReviewActionError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState<ReviewDecision | null>(null);
  const fieldId = useId();

  if (!reviewStep) {
    return (
      <section className="review-decision" aria-label={t("评审", "Review")}>
        <p className="review-empty">
          {t("本任务没有需要人工评审的步骤。", "No steps in this task require human review.")}
        </p>
      </section>
    );
  }

  if (!openReview) {
    const record = [...props.reviews]
      .filter((candidate) => candidate.stepId === reviewStep.stepId)
      .sort((a, b) => b.attempt - a.attempt)[0];
    return (
      <section className="review-decision" aria-label={t("评审", "Review")}>
        <h3>
          {reviewStep.executor} · {reviewStep.stepId}
        </h3>
        {record ? (
          <dl className="review-record">
            <dt>{t("状态", "Status")}</dt>
            <dd>
              {record.status === "approved" ? t("已通过", "Approved") : t("已退回", "Returned")}
            </dd>
            <dt>{t("指定负责人", "Assigned reviewer")}</dt>
            <dd>{record.assignedReviewerId}</dd>
            <dt>{t("实际操作人", "Decided by")}</dt>
            <dd>{record.decidedByActorId ?? t("未记录", "No record yet")}</dd>
            <dt>{t("产出尝试", "Output attempt")}</dt>
            <dd>#{record.attempt}</dd>
            {record.decidedAt ? (
              <>
                <dt>{t("处理时间", "Decision time")}</dt>
                <dd>{record.decidedAt}</dd>
              </>
            ) : null}
            {record.reason ? (
              <>
                <dt>{t("退回原因", "Reason for return")}</dt>
                <dd>{record.reason}</dd>
              </>
            ) : null}
          </dl>
        ) : (
          <p className="review-empty">
            {t(
              "评审尚未开始：等待全部前置步骤完成。",
              "Review has not started: waiting for all preceding steps to complete.",
            )}
          </p>
        )}
      </section>
    );
  }

  const candidates = props.steps.filter(
    (step) =>
      step.reviewerId === undefined &&
      affectedDownstream(
        props.steps,
        step.stepId,
        props.consumedOutputs,
        props.consumptionRecording,
      ).includes(reviewStep.stepId),
  );
  const downstream = target
    ? affectedDownstream(props.steps, target, props.consumedOutputs, props.consumptionRecording)
    : [];
  const reviewerId = openReview.effectiveReviewerId ?? openReview.assignedReviewerId;
  const isDeputy = reviewerId !== props.currentUserId;
  const readOnly = props.readOnly || (isDeputy && reviewStep.assignedReviewerOnly);

  const submit = async (decision: "approve" | "return") => {
    if (readOnly || inFlight.current || submitted || props.outputReady === false) return;
    inFlight.current = true;
    setError(null);
    setSubmitting(true);
    try {
      const input = pending ?? {
        stepId: openReview.stepId,
        attempt: openReview.attempt,
        requestId: SecureRandom.uuidV4Unsafe(),
        decision,
        reason,
        ...(decision === "return" ? { returnToStepId: target } : {}),
      };
      setPending(input);
      await props.onDecide(input);
      setSubmitted(true);
    } catch (caught) {
      const failure =
        caught && typeof caught === "object" && "code" in caught && "message" in caught
          ? (caught as ReviewActionError)
          : {
              code: "network_error",
              message: caught instanceof Error ? caught.message : "连接中断，请重试原操作。",
            };
      if (
        [
          "invalid_request",
          "blank_reason",
          "invalid_return_target",
          "review_not_open",
          "idempotency_conflict",
        ].includes(failure.code)
      )
        setPending(null);
      setError(failure);
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  return (
    <section
      className="review-decision"
      aria-label={t("评审 {step}", "Review {step}", { step: reviewStep.stepId })}
    >
      <h3>
        {reviewStep.executor} · {reviewStep.stepId}{" "}
        <span className="review-attempt">#{openReview.attempt}</span>
        {readOnly ? (
          <span className="review-note">
            {t("指定负责人", "Assigned reviewer")} {reviewerId}
          </span>
        ) : isDeputy ? (
          <span className="review-deputy">
            {t("代办 · 指定负责人 {reviewer}", "Acting on behalf of assigned reviewer {reviewer}", {
              reviewer: reviewerId,
            })}
          </span>
        ) : null}
      </h3>
      <p className="review-note">
        {t("当前操作人 {actor}", "Acting administrator: {actor}", { actor: props.currentUserId })}
      </p>
      {props.output}
      {!readOnly && (
        <>
          <div className="review-actions">
            <button
              type="button"
              className="review-approve"
              disabled={
                props.outputReady === false ||
                submitting ||
                submitted ||
                pending?.decision === "return"
              }
              onClick={() => submit("approve")}
            >
              {t("通过", "Approve")}
            </button>
            <button
              type="button"
              className="review-return"
              disabled={
                props.outputReady === false ||
                submitting ||
                submitted ||
                pending?.decision === "approve" ||
                reason.trim().length === 0 ||
                target.length === 0
              }
              onClick={() => submit("return")}
            >
              {t("退回", "Return for rework")}
            </button>
          </div>
          <div className="review-fields">
            <label htmlFor={`${fieldId}-reason`}>
              {t("退回原因（必填）", "Reason for return (required)")}
            </label>
            <textarea
              id={`${fieldId}-reason`}
              disabled={submitting || submitted || pending !== null}
              value={reason}
              required
              onChange={(event) => setReason(event.target.value)}
              placeholder={t("说明这条产出为什么需要返工", "Explain why this output needs rework")}
            />
            <label htmlFor={`${fieldId}-target`}>{t("返工目标", "Rework target")}</label>
            <select
              id={`${fieldId}-target`}
              disabled={submitting || submitted || pending !== null}
              value={target}
              required
              onChange={(event) => setTarget(event.target.value)}
            >
              <option value="">{t("选择要返工的步骤", "Select a step to rework")}</option>
              {candidates.map((step) => (
                <option key={step.stepId} value={step.stepId}>
                  {step.stepId} · {statusLabel(step.status, t)}
                </option>
              ))}
            </select>
            <p aria-live="polite" className="review-impact">
              {downstream.length > 0
                ? t(
                    "受影响下游：{steps}，退回后将创建新尝试并需重新评审。",
                    "Affected downstream steps: {steps}. Returning creates new attempts and requires review again.",
                    { steps: downstream.join(t("、", ", ")) },
                  )
                : t(
                    "选择返工目标后显示受影响的下游步骤。",
                    "Select a rework target to see the affected downstream steps.",
                  )}
            </p>
          </div>
          {error ? (
            <p role="alert" className="review-error">
              {t("操作失败（{code}）：{message}", "Action failed ({code}): {message}", {
                code: error.code,
                message: error.message,
              })}
            </p>
          ) : null}
          {!reviewStep.assignedReviewerOnly && (
            <p className="review-note">
              {t(
                "重复提交不会产生额外评审结果；其他管理员处理后将显示其操作记录。",
                "Repeated submissions do not create additional review results; other administrators' actions appear here once handled.",
              )}
            </p>
          )}
        </>
      )}
    </section>
  );
}
