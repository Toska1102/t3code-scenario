import * as Schema from "effect/Schema";

export const WorkbenchFileId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/));
export const WorkbenchMaterialReference = Schema.Struct({
  materialId: Schema.String.check(Schema.isPattern(/^wbmat-[0-9a-f-]{36}$/)),
  scope: Schema.Struct({ kind: Schema.Literal("project"), projectId: WorkbenchFileId }),
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  digest: Schema.String,
  stagedAt: Schema.String,
});
export type WorkbenchMaterialReference = typeof WorkbenchMaterialReference.Type;

export const WorkbenchTaskMaterials = Schema.Struct({
  projectId: WorkbenchFileId,
  taskId: WorkbenchFileId,
  ownerId: Schema.String,
  materialIds: Schema.Array(Schema.String).check(Schema.isMaxLength(20)),
});
export type WorkbenchTaskMaterials = typeof WorkbenchTaskMaterials.Type;

export const WorkbenchOutputReference = Schema.Struct({
  projectId: WorkbenchFileId,
  taskId: WorkbenchFileId,
  materialId: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  digest: Schema.String,
});
export type WorkbenchOutputReference = typeof WorkbenchOutputReference.Type;

export const WorkbenchSavedReceipt = Schema.Struct({
  projectId: WorkbenchFileId,
  taskId: WorkbenchFileId,
  attemptId: WorkbenchFileId,
  deliveryId: Schema.String,
  state: Schema.Literals(["saved", "pending-delivery"]),
  summary: Schema.String,
  text: Schema.optional(Schema.String),
  files: Schema.Array(WorkbenchOutputReference),
  savedAt: Schema.optional(Schema.String),
  failureReason: Schema.optional(Schema.String),
});
export type WorkbenchSavedReceipt = typeof WorkbenchSavedReceipt.Type;

export function workbenchFilesPath(projectId: string): string {
  return `/api/workbench/projects/${encodeURIComponent(projectId)}`;
}

export function workbenchMaterialPath(
  projectId: string,
  materialId: string,
  taskId?: string,
): string {
  const base = workbenchFilesPath(projectId);
  return `${base}${taskId === undefined ? "" : `/tasks/${encodeURIComponent(taskId)}`}/materials/${encodeURIComponent(materialId)}`;
}
