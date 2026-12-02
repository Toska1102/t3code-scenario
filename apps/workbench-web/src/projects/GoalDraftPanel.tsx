import { useState } from "react";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { WorkbenchGoalDraft } from "@t3tools/contracts";

import { useCopy } from "../i18n/LanguageProvider";
import { RootGoalContent } from "./RootGoalContent";
import { rootGoalClient, type RootGoalSnapshot } from "./rootGoalClient";

const optionalFields = ["audience", "materialScope", "deliverable", "acceptance"] as const;
type DraftFields = Record<keyof WorkbenchGoalDraft, string>;

const fieldsOf = (draft: WorkbenchGoalDraft): DraftFields => ({
  goal: draft.goal,
  audience: draft.audience ?? "",
  materialScope: draft.materialScope ?? "",
  deliverable: draft.deliverable ?? "",
  acceptance: draft.acceptance ?? "",
});

function draftInput(fields: DraftFields): WorkbenchGoalDraft {
  return {
    goal: fields.goal.trim(),
    ...Object.fromEntries(
      optionalFields.flatMap((field) => {
        const value = fields[field].trim();
        return value ? [[field, value]] : [];
      }),
    ),
  };
}

export function GoalDraftPanel({
  projectId,
  snapshot,
  onChanged,
}: {
  projectId: string;
  snapshot: RootGoalSnapshot & { draft: WorkbenchGoalDraft };
  onChanged: () => void;
}) {
  const t = useCopy();
  const [fields, setFields] = useState(() => fieldsOf(snapshot.draft));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const labels = {
    goal: t("目标", "Goal"),
    audience: t("读者", "Audience"),
    materialScope: t("资料范围", "Material scope"),
    deliverable: t("交付物", "Deliverable"),
    acceptance: t("验收条件", "Acceptance criteria"),
  };
  const input = draftInput(fields);
  const dirty = JSON.stringify(input) !== JSON.stringify(draftInput(fieldsOf(snapshot.draft)));
  const planning = snapshot.status === "queued" || snapshot.status === "planning";
  const planVersionId =
    snapshot.status === "awaiting_start" ? snapshot.execution?.workflowVersionId : undefined;
  const roles = new Map(snapshot.detail?.graph.steps.map((step) => [step.id, step.agentName]));
  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("操作失败，请重试。", "Action failed. Retry."),
      );
    } finally {
      setBusy(false);
      onChanged();
    }
  }
  const save = () => rootGoalClient.updateDraft(projectId, snapshot.taskId, input);
  return (
    <section className="goal-draft product-card" aria-label={t("任务草稿", "Task draft")}>
      <h2>{t("任务草稿", "Task draft")}</h2>
      <p className="product-muted">
        {t(
          "确认启动前只进行讨论和规划，不会派发任何岗位。",
          "Until you confirm, only discussion and planning happen. No role is dispatched.",
        )}
      </p>
      {(Object.keys(labels) as (keyof typeof labels)[]).map((field) => (
        <label key={field} className="goal-draft-field">
          <span>{labels[field]}</span>
          <textarea
            value={fields[field]}
            rows={field === "goal" ? 3 : 1}
            disabled={busy || planning}
            onChange={(event) => setFields({ ...fields, [field]: event.target.value })}
          />
        </label>
      ))}
      <div className="goal-result-actions">
        {dirty && (
          <button
            type="button"
            className="product-button"
            disabled={busy || planning}
            onClick={() => void act(save)}
          >
            {t("保存草稿", "Save draft")}
          </button>
        )}
        <button
          type="button"
          className="product-button"
          disabled={busy || planning || !input.goal}
          onClick={() =>
            void act(async () => {
              if (dirty) await save();
              await rootGoalClient.preview(projectId, snapshot.taskId);
            })
          }
        >
          {planVersionId && !dirty
            ? t("重新生成预览", "Regenerate preview")
            : t("生成拆分预览", "Generate split preview")}
        </button>
        {planVersionId && !dirty && (
          <button
            type="button"
            className="product-button"
            disabled={busy}
            onClick={() =>
              void act(() =>
                rootGoalClient.start(projectId, snapshot.taskId, {
                  requestId: SecureRandom.uuidV4Unsafe(),
                  planVersionId,
                }),
              )
            }
          >
            {t("确认启动", "Confirm and start")}
          </button>
        )}
      </div>
      {planning && <p role="status">{t("正在生成拆分预览…", "Generating the split preview…")}</p>}
      {!planning && snapshot.message ? (
        <div role="status">
          <RootGoalContent value={snapshot.message} />
        </div>
      ) : null}
      {error && <p role="alert">{error}</p>}
      {planVersionId && (
        <ol className="goal-draft-preview" aria-label={t("拆分预览", "Split preview")}>
          {snapshot.steps.map((step) => {
            const id = String(step.id);
            const dependsOn = Array.isArray(step.dependsOn) ? step.dependsOn.map(String) : [];
            return (
              <li key={id}>
                <strong>{String(step.taskType ?? id)}</strong>
                <dl>
                  <dt>{t("负责岗位", "Role")}</dt>
                  <dd>{roles.get(id) || String(step.nodeId)}</dd>
                  <dt>{t("预期产出", "Expected output")}</dt>
                  <dd>{String(step.expectedOutput)}</dd>
                  <dt>{t("依赖", "Depends on")}</dt>
                  <dd>{dependsOn.length ? dependsOn.join(", ") : t("无", "None")}</dd>
                </dl>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
