import * as SecureRandom from "effect/crypto/SecureRandom";
import { useRef, useState, type FormEvent } from "react";
import type { RequestWorkbenchGoalAdjustment, TaskDetailSnapshot } from "@t3tools/contracts";
import { useCopy } from "../i18n/LanguageProvider";
import { ProductModal } from "../product-shell/ProductModal";
import { rootGoalClient, type RootGoalSnapshot } from "./rootGoalClient";

type AdjustmentTarget = Pick<RequestWorkbenchGoalAdjustment, "stepId" | "attempt" | "nodeId"> & {
  title: string;
  role: string;
};

export function adjustmentActionLabel(t: ReturnType<typeof useCopy>, action: "redo" | "replan") {
  return action === "redo" ? t("重做步骤", "Redo step") : t("改计划", "Change plan");
}

function AdjustmentForm({
  projectId,
  taskId,
  title,
  versionId,
  targets,
  question,
  onClose,
  onSent,
}: {
  projectId: string;
  taskId: string;
  title: string;
  versionId: string;
  targets: readonly AdjustmentTarget[];
  question: RootGoalSnapshot["adjustmentQuestion"];
  onClose: () => void;
  onSent: () => void;
}) {
  const t = useCopy();
  const [anchor] = useState({ versionId, targets, question });
  const [stepId, setStepId] = useState(
    question?.request.stepId ?? (targets.length === 1 ? targets[0]!.stepId : ""),
  );
  const [action, setAction] = useState<RequestWorkbenchGoalAdjustment["action"]>(
    question?.request.action ?? "redo",
  );
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const receipt = useRef<{ body: string; requestId: string } | undefined>(undefined);
  const target = anchor.targets.find((step) => step.stepId === stepId);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !target || !text.trim()) return;
    const { stepId, attempt, nodeId } = target;
    const input = {
      action,
      stepId,
      attempt,
      nodeId,
      planVersionId: anchor.versionId,
      text: text.trim(),
      ...(anchor.question && { clarifies: anchor.question.request.requestId }),
    };
    const body = JSON.stringify(input);
    if (receipt.current?.body !== body)
      receipt.current = { body, requestId: SecureRandom.uuidV4Unsafe() };
    setPending(true);
    setError(undefined);
    try {
      await rootGoalClient.adjust(projectId, taskId, {
        ...input,
        requestId: receipt.current.requestId,
      });
      onSent();
      onClose();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("无法提交调整。", "Could not request adjustment."),
      );
      setPending(false);
    }
  }

  return (
    <ProductModal title={t("调整任务", "Adjust task")} onClose={onClose} dismissDisabled={pending}>
      <p className="break-all">{title}</p>
      <p className="product-muted break-all">
        {t("计划版本 {version}", "Plan revision {version}", { version: anchor.versionId })}
      </p>
      {anchor.question && <p>{anchor.question.message}</p>}
      <form onSubmit={submit}>
        <fieldset disabled={pending}>
          <label>
            {t("当前步骤与目标岗位", "Current step and target role")}
            <select
              disabled={Boolean(anchor.question)}
              value={stepId}
              onChange={(event) => setStepId(event.target.value)}
            >
              {anchor.targets.length > 1 && (
                <option value="" disabled>
                  {t("选择步骤", "Select step")}
                </option>
              )}
              {anchor.targets.map((step) => (
                <option key={step.stepId} value={step.stepId}>
                  {t("{step} · {role} · 尝试 {attempt}", "{step} · {role} · attempt {attempt}", {
                    step: step.title,
                    role: step.role,
                    attempt: step.attempt,
                  })}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t("调整方式", "Adjustment type")}
            <select
              disabled={Boolean(anchor.question)}
              value={action}
              onChange={(event) => setAction(event.target.value === "replan" ? "replan" : "redo")}
            >
              <option value="redo">{adjustmentActionLabel(t, "redo")}</option>
              <option value="replan">{adjustmentActionLabel(t, "replan")}</option>
            </select>
          </label>
          <label>
            {t("调整意图", "Adjustment intent")}
            <textarea
              value={text}
              onChange={(event) => setText(event.target.value)}
              rows={3}
              required
            />
          </label>
        </fieldset>
        {error && (
          <p role="alert" className="product-error">
            {error}
          </p>
        )}
        <footer className="product-actions">
          <button
            type="submit"
            className="product-button primary"
            disabled={pending || !target || !text.trim()}
          >
            {t("提交根岗位确认", "Send to root role for confirmation")}
          </button>
        </footer>
      </form>
    </ProductModal>
  );
}

export function RootGoalAdjustment({
  projectId,
  snapshot,
  detail,
  onSent,
}: {
  projectId: string;
  snapshot: RootGoalSnapshot;
  detail: TaskDetailSnapshot;
  onSent: () => void;
}) {
  const t = useCopy();
  const [mode, setMode] = useState<"new" | "answer" | null>(null);
  const versionId = snapshot.execution?.workflowVersionId;
  const targets = snapshot.steps.flatMap(({ id, nodeId, attempt }) => {
    if (typeof id !== "string" || typeof nodeId !== "string" || typeof attempt !== "number")
      return [];
    const node = detail.graph.steps.find((step) => step.id === id);
    return [
      { stepId: id, nodeId, attempt, title: node?.title ?? id, role: node?.agentName || nodeId },
    ];
  });
  if (!versionId || !targets.length || snapshot.status === "cancelled") return null;
  const pending = snapshot.adjustmentPending;
  return (
    <>
      <button
        type="button"
        className="product-button"
        disabled={pending}
        onClick={() => setMode("new")}
      >
        {pending
          ? t("等待根岗位确认", "Waiting for root confirmation")
          : t("调整任务", "Adjust task")}
      </button>
      {snapshot.adjustmentQuestion && (
        <button
          type="button"
          className="product-button"
          disabled={pending}
          onClick={() => setMode("answer")}
        >
          {t("补充调整说明", "Answer adjustment question")}
        </button>
      )}
      {mode && (
        <AdjustmentForm
          projectId={projectId}
          taskId={snapshot.taskId}
          title={detail.title}
          versionId={versionId}
          targets={targets}
          question={mode === "answer" ? snapshot.adjustmentQuestion : undefined}
          onClose={() => setMode(null)}
          onSent={onSent}
        />
      )}
    </>
  );
}
