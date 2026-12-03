import { useState } from "react";
import type { WorkbenchTaskReplanChanges } from "@t3tools/contracts";

/** Localized names for the plan fields the replan diff can change. */
export function planChangeFieldLabel(field: string, t: (zh: string, en: string) => string) {
  switch (field) {
    case "nodeId":
      return t("负责岗位", "Role");
    case "input":
      return t("要求", "Requirement");
    case "expectedOutput":
      return t("预期产出", "Expected output");
    case "taskType":
      return t("任务类型", "Task type");
    case "dependsOn":
      return t("依赖", "Dependencies");
    case "reviewRuleIds":
    case "reviewRules":
      return t("评审关口", "Review gates");
    default:
      return field;
  }
}

import { useCopy } from "../i18n/LanguageProvider";
import { ProductModal } from "../product-shell/ProductModal";

export interface GoalPlanStep {
  readonly id: string;
  readonly taskType: string;
  readonly role: string;
  readonly input: string;
  readonly expectedOutput: string;
  readonly dependsOn: readonly string[];
  readonly reviews: readonly string[];
}

/**
 * The full plan for one exact version. Its confirm button is the only control that
 * authorizes execution; replanning reuses it with its own confirm label and consequence.
 */
export function PlanChangeSummary({
  changes,
}: {
  changes: WorkbenchTaskReplanChanges;
}) {
  const t = useCopy();
  return (
    <dl className="goal-replan-diff" aria-label={t("新版计划差异", "New plan changes")}>
      <dt>{t("新增步骤", "Added steps")}</dt>
      <dd>{changes.added.join(", ") || t("无", "None")}</dd>
      <dt>{t("移除步骤", "Removed steps")}</dt>
      <dd>{changes.removed.join(", ") || t("无", "None")}</dd>
      <dt>{t("改动步骤", "Changed steps")}</dt>
      <dd>
        {changes.changed
          .map(
            (change) =>
              `${change.stepId} (${change.fields
                .map((field) => planChangeFieldLabel(field, t))
                .join(", ")})`,
          )
          .join("; ") || t("无", "None")}
      </dd>
      <dt>{t("资料范围", "Material scope")}</dt>
      <dd>
        {[
          ...changes.materialsAdded.map((id) => `+${id}`),
          ...changes.materialsRemoved.map((id) => `-${id}`),
        ].join(", ") || t("无变化", "Unchanged")}
      </dd>
    </dl>
  );
}

export function GoalPlanDialog({
  title,
  versionId,
  steps,
  materials,
  confirmLabel,
  consequence,
  changes,
  stale = false,
  onViewLatest,
  onConfirm,
  onClose,
}: {
  title: string;
  versionId: string;
  steps: readonly GoalPlanStep[];
  materials: readonly string[];
  confirmLabel: string;
  consequence?: string;
  changes?: WorkbenchTaskReplanChanges | undefined;
  /** A newer plan version exists: this one can no longer be confirmed. */
  stale?: boolean;
  onViewLatest?: () => void;
  onConfirm?: (() => Promise<void>) | undefined;
  /** `edit` returns to the composer; `dismiss` returns focus to the opener. */
  onClose: (reason: "edit" | "dismiss" | "confirmed") => void;
}) {
  const t = useCopy();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function confirm() {
    if (!onConfirm || busy) return;
    setBusy(true);
    setError("");
    try {
      await onConfirm();
      onClose("confirmed");
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("操作失败，请重试。", "Action failed. Retry."),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <ProductModal
      className="original-plan-modal"
      title={title}
      onClose={() => onClose("dismiss")}
      dismissDisabled={busy}
    >
      <p className="break-all">
        {t("计划版本 {version}", "Plan version {version}", { version: versionId })}
      </p>
      <ol className="goal-draft-preview" aria-label={t("完整计划步骤", "Full plan steps")}>
        {steps.map((step) => (
          <li key={step.id}>
            <strong>{step.taskType || step.id}</strong>
            <dl>
              <dt>{t("负责岗位", "Role")}</dt>
              <dd>{step.role}</dd>
              <dt>{t("要求", "Requirement")}</dt>
              <dd>{step.input}</dd>
              <dt>{t("预期产出", "Expected output")}</dt>
              <dd>{step.expectedOutput}</dd>
              <dt>{t("依赖", "Depends on")}</dt>
              <dd>{step.dependsOn.length ? step.dependsOn.join(", ") : t("无", "None")}</dd>
              <dt>{t("评审关口", "Review gates")}</dt>
              <dd>{step.reviews.length ? step.reviews.join(", ") : t("无", "None")}</dd>
            </dl>
          </li>
        ))}
      </ol>
      <p>
        {t("资料范围", "Material scope")}
        {": "}
        {materials.length ? materials.join(", ") : t("无", "None")}
      </p>
      {changes && <PlanChangeSummary changes={changes} />}
      {consequence && <p>{consequence}</p>}
      {stale && (
        <p role="alert">
          {t(
            "已有更新的一版计划，这一版不能确认。返回最新计划后再确认。",
            "A newer plan version exists, so this one cannot be confirmed. Open the latest plan and confirm that.",
          )}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      <footer className="goal-result-actions">
        <button
          type="button"
          className="product-button"
          disabled={busy}
          onClick={() => onClose("edit")}
        >
          {t("返回修改", "Back to editing")}
        </button>
        {stale && onViewLatest && (
          <button type="button" className="product-button" disabled={busy} onClick={onViewLatest}>
            {t("查看最新计划", "View latest plan")}
          </button>
        )}
        {onConfirm && !stale && (
          <button
            type="button"
            className="product-button product-primary"
            disabled={busy}
            onClick={() => void confirm()}
          >
            {confirmLabel}
          </button>
        )}
      </footer>
    </ProductModal>
  );
}
