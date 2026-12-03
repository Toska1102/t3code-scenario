import { useRef, useState, useSyncExternalStore } from "react";
import type { WorkbenchGoalDraft } from "@t3tools/contracts";

import { useCopy } from "../i18n/LanguageProvider";
import { createWorkbenchFilesClient } from "../files/filesClient";
import { MaterialsPanel } from "../files/MaterialsPanel";
import {
  createMaterialsDraftController,
  type MaterialsDraftUploadItem,
} from "../files/materialsDraftController";
import { GoalPlanDialog, type GoalPlanStep } from "./GoalPlanDialog";
import { productClient } from "./productClient";
import { RootGoalContent } from "./RootGoalContent";
import { rootGoalClient, type RootGoalSnapshot } from "./rootGoalClient";

const optionalFields = ["audience", "materialScope", "deliverable", "acceptance"] as const;
type DraftFields = Pick<WorkbenchGoalDraft, "goal" | (typeof optionalFields)[number]>;

const fieldsOf = (draft: WorkbenchGoalDraft): DraftFields => ({
  goal: draft.goal,
  audience: draft.audience ?? "",
  materialScope: draft.materialScope ?? "",
  deliverable: draft.deliverable ?? "",
  acceptance: draft.acceptance ?? "",
});

function draftInput(fields: DraftFields, materialIds: readonly string[]): WorkbenchGoalDraft {
  return {
    goal: fields.goal.trim(),
    ...Object.fromEntries(
      optionalFields.flatMap((field) => {
        const value = (fields[field] ?? "").trim();
        return value ? [[field, value] as const] : [];
      }),
    ),
    ...(materialIds.length ? { materialIds: [...materialIds] } : {}),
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
  // The dialog keeps the exact version it opened, so a newer preview cannot relabel it.
  const [openPlan, setOpenPlan] = useState<{
    versionId: string;
    steps: readonly GoalPlanStep[];
    materials: readonly string[];
  }>();
  const opener = useRef<HTMLButtonElement>(null);
  const goalField = useRef<HTMLTextAreaElement>(null);
  const [materialsController] = useState(createMaterialsDraftController);
  const materialsState = useSyncExternalStore(
    materialsController.subscribe,
    materialsController.getState,
  );
  const [filesClient] = useState(() => createWorkbenchFilesClient(projectId));
  const [selected, setSelected] = useState<readonly string[]>(snapshot.draft.materialIds ?? []);
  const labels = {
    goal: t("目标", "Goal"),
    audience: t("读者", "Audience"),
    materialScope: t("资料范围", "Material scope"),
    deliverable: t("交付物", "Deliverable"),
    acceptance: t("验收条件", "Acceptance criteria"),
  } as const;
  const savedInput = draftInput(fieldsOf(snapshot.draft), snapshot.draft.materialIds ?? []);
  const input = () =>
    draftInput(fields, [
      ...new Set([
        ...selected,
        ...materialsState.items
          .filter((item) => item.materialId !== undefined && item.status === "uploaded")
          .map((item) => item.materialId!),
      ]),
    ]);
  const unsettledMaterials = materialsState.items.some((item) => item.status !== "uploaded");
  const sameIds = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((id) => b.includes(id));
  const dirty =
    JSON.stringify(input()) !== JSON.stringify(savedInput) ||
    !sameIds(selected, snapshot.draft.materialIds ?? []);
  const planning = snapshot.status === "queued" || snapshot.status === "planning";
  const planVersionId =
    snapshot.status === "awaiting_start" ? snapshot.execution?.workflowVersionId : undefined;
  const roles = new Map(snapshot.detail?.graph.steps.map((step) => [step.id, step.agentName]));
  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
      for (const item of materialsState.items)
        if (item.status === "uploaded") materialsController.remove(item.localId);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("操作失败，请重试。", "Action failed. Retry."),
      );
    } finally {
      setBusy(false);
      onChanged();
    }
  }
  async function openFullPlan() {
    if (!planVersionId) return;
    const versionId = planVersionId;
    const steps = snapshot.steps;
    const materialIds = snapshot.draft.materialIds ?? [];
    // Names are a readability aid; the dialog still opens with IDs if either read fails.
    const [organization, materials] = await Promise.all([
      snapshot.teamId
        ? productClient
            .organization(snapshot.teamId)
            .then(({ organization }) => organization)
            .catch(() => undefined)
        : undefined,
      materialIds.length ? filesClient.list().catch(() => []) : [],
    ]);
    const nodes = organization?.nodes ?? [];
    const reviewName = (ownerNodeId: string, ruleId: string) => {
      const rule = nodes
        .find((node) => node.id === ownerNodeId)
        ?.reviewRules.find((item) => item.id === ruleId);
      const reviewer = nodes.find((node) => node.id === rule?.reviewerNodeId)?.name;
      return rule && reviewer
        ? t("{type}（评审人：{reviewer}）", "{type} (Reviewer: {reviewer})", {
            type: rule.taskType,
            reviewer,
          })
        : ruleId;
    };
    setOpenPlan({
      versionId,
      steps: steps.map((step) => {
        const id = String(step.id);
        const nodeId = String(step.nodeId);
        const refs = Array.isArray(step.reviewRules)
          ? step.reviewRules.flatMap((rule) =>
              rule && typeof rule === "object" && "ruleId" in rule && "ownerNodeId" in rule
                ? [{ ownerNodeId: String(rule.ownerNodeId), ruleId: String(rule.ruleId) }]
                : [],
            )
          : Array.isArray(step.reviewRuleIds)
            ? step.reviewRuleIds.map((ruleId) => ({ ownerNodeId: nodeId, ruleId: String(ruleId) }))
            : [];
        return {
          id,
          taskType: String(step.taskType ?? id),
          role: roles.get(id) || nodes.find((node) => node.id === nodeId)?.name || nodeId,
          input: String(step.input ?? ""),
          expectedOutput: String(step.expectedOutput ?? ""),
          dependsOn: Array.isArray(step.dependsOn) ? step.dependsOn.map(String) : [],
          reviews: refs.map((ref) => reviewName(ref.ownerNodeId, ref.ruleId)),
        };
      }),
      materials: materialIds.map(
        (id) => materials.find((material) => material.materialId === id)?.name ?? id,
      ),
    });
  }
  const save = () => rootGoalClient.updateDraft(projectId, snapshot.taskId, input());
  async function upload(item: MaterialsDraftUploadItem) {
    const { previousMaterialId, ...uploadItem } = item;
    const receipt = await filesClient.upload({
      ...uploadItem,
      ...(previousMaterialId ? { previousMaterialId } : {}),
    });
    setSelected((current) => [
      ...current.filter((id) => id !== item.previousMaterialId),
      receipt.materialId,
    ]);
    return receipt;
  }
  const removeMaterial = (materialId: string) => {
    setSelected((current) => current.filter((id) => id !== materialId));
  };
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
            {...(field === "goal" && { ref: goalField })}
            disabled={busy}
            onChange={(event) => setFields({ ...fields, [field]: event.target.value })}
          />
        </label>
      ))}
      <MaterialsPanel
        controller={materialsController}
        label={t("目标附件", "Goal attachments")}
        emptyText={t("可上传文件作为任务材料。", "Upload files as task materials.")}
        onUpload={upload}
        onRemoveUploaded={removeMaterial}
        disabled={busy}
      />
      {selected
        .filter((id) => !materialsState.items.some((item) => item.materialId === id))
        .map((id) => (
          <div key={id} className="product-title-row">
            <span>{id}</span>
            <span>{t("已附上", "Attached")}</span>
            <button
              type="button"
              className="product-button"
              aria-label={t("移除附件", "Remove attachment")}
              disabled={busy}
              onClick={() => removeMaterial(id)}
            >
              {t("移除", "Remove")}
            </button>
          </div>
        ))}
      <div className="goal-result-actions">
        {dirty && !unsettledMaterials && (
          <button
            type="button"
            className="product-button"
            disabled={busy}
            onClick={() => void act(save)}
          >
            {t("保存草稿", "Save draft")}
          </button>
        )}
        <button
          type="button"
          className="product-button"
          disabled={busy || planning || unsettledMaterials || !input().goal}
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
            ref={opener}
            type="button"
            className="product-button product-primary"
            disabled={busy}
            onClick={() => void openFullPlan()}
          >
            {t("查看完整计划", "View full plan")}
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
      {openPlan && planVersionId && !dirty && (
        <GoalPlanDialog
          title={t("{task} · 完整计划", "{task} · Full plan", {
            task: snapshot.draft.goal || snapshot.goal,
          })}
          versionId={openPlan.versionId}
          steps={openPlan.steps}
          materials={openPlan.materials}
          stale={openPlan.versionId !== planVersionId}
          confirmLabel={t("确认并开始执行", "Confirm and start")}
          onConfirm={async () => {
            await rootGoalClient.start(projectId, snapshot.taskId, {
              // One intent per version: repeats and lost receipts replay the same start.
              requestId: `start/${openPlan.versionId}`,
              planVersionId: openPlan.versionId,
            });
            onChanged();
          }}
          onViewLatest={() => void openFullPlan()}
          onClose={(reason) => {
            setOpenPlan(undefined);
            // The dialog unmounts after this; return focus where the user is headed.
            queueMicrotask(() => (reason === "edit" ? goalField.current : opener.current)?.focus());
          }}
        />
      )}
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
