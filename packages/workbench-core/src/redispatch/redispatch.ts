// 再次派发计划与字段重匹配（故事 29、31；裁决 D10）。
// 默认沿用历史任务的确切版本；只能显式切到同流程已确认版本；同版本列表按版本 ID 过滤（R01）。
import type { DispatchFieldDef, TaskRecord, WorkflowVersionSnapshot } from "./types.ts";

export interface RedispatchPlan {
  defaultVersionId: string;
  selectedVersionId: string;
  switchableVersions: WorkflowVersionSnapshot[];
  sameVersionTasks: TaskRecord[];
}

export function planRedispatch(input: {
  source: { kind: "version"; versionId: string } | { kind: "task"; task: TaskRecord };
  versions: WorkflowVersionSnapshot[];
  tasks: TaskRecord[];
  selectedVersionId?: string;
}): RedispatchPlan {
  const defaultVersionId =
    input.source.kind === "task" ? input.source.task.versionId : input.source.versionId;
  const workflowId =
    input.source.kind === "task"
      ? input.source.task.workflowId
      : input.versions.find((version) => version.versionId === defaultVersionId)?.workflowId;
  const switchableVersions = confirmedWorkflowVersions(input.versions, workflowId);
  const selectedVersionId =
    switchableVersions.find((version) => version.versionId === input.selectedVersionId)
      ?.versionId ?? defaultVersionId;
  return {
    defaultVersionId,
    selectedVersionId,
    switchableVersions,
    sameVersionTasks: input.tasks.filter(
      (task) => task.workflowId === workflowId && task.versionId === selectedVersionId,
    ),
  };
}

export function confirmedWorkflowVersions<Version extends { workflowId: string; status?: string }>(
  versions: readonly Version[],
  workflowId: string | undefined,
): Version[] {
  return versions.filter(
    (version) =>
      version.workflowId === workflowId &&
      (version.status === undefined || version.status === "confirmed"),
  );
}

type MatchableField = { readonly id: string; readonly kind: string; readonly required?: boolean };

export function matchDispatchFields<Field extends MatchableField>(
  target: readonly Field[],
  previous: readonly MatchableField[],
) {
  const previousById = new Map(previous.map((field) => [field.id, field]));
  const matching = target.filter((field) => previousById.get(field.id)?.kind === field.kind);
  const matchingIds = new Set(matching.map((field) => field.id));
  return {
    matching,
    newRequired: target.filter(
      (field) =>
        field.required && (!matchingIds.has(field.id) || !previousById.get(field.id)?.required),
    ),
  };
}

export interface RematchedField extends DispatchFieldDef {
  value: string;
}

export interface FieldRematchResult {
  fields: RematchedField[];
  /** 目标版本必填但当前无值的字段，含因版本切换新增的必填项。 */
  missingRequired: DispatchFieldDef[];
  /** 相对上一版本新增的必填字段 ID，提交界面需明确提示补填。 */
  newRequiredFieldIds: string[];
}

export function rematchFields(
  target: WorkflowVersionSnapshot,
  previousFields: DispatchFieldDef[],
  currentValues: Record<string, string>,
  reusePreviousMaterials: boolean,
): FieldRematchResult {
  const { matching, newRequired } = matchDispatchFields(target.fields, previousFields);
  const matchingIds = new Set(matching.map((field) => field.id));
  const fields = target.fields.map((field) => ({
    ...field,
    value:
      reusePreviousMaterials && matchingIds.has(field.id) ? (currentValues[field.id] ?? "") : "",
  }));
  const missingRequired = fields.filter((field) => field.required && !field.value.trim());
  const newRequiredFieldIds = newRequired.map((field) => field.id);
  return { fields, missingRequired, newRequiredFieldIds };
}
