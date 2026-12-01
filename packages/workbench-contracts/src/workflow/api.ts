import type { WorkflowMaterial, ProjectResult } from "../project/types.ts";
import type { TeamGraphSnapshot, WorkflowDraft } from "./types.ts";

export const workflowApiPath = (projectId: string, workflowId?: string) =>
  `/api/workbench/projects/${encodeURIComponent(projectId)}/workflows${workflowId === undefined ? "" : `/${encodeURIComponent(workflowId)}`}`;

export interface WorkflowProjectContext {
  project: { id: string; name: string; teamId: string | null; workDirectory?: string | null };
  teamGraph: TeamGraphSnapshot;
}

export interface CreateWorkflowRequest {
  submissionKey: string;
  name?: string;
  description?: string;
  materials: WorkflowMaterial[];
}

export type CreateWorkflowResponse = ProjectResult<WorkflowDraft>;

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");
export const isRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const nullableRevision = (value: unknown) => value === null || isRevision(value);

export function isWorkflowDraft(value: unknown): value is WorkflowDraft {
  if (
    !isObject(value) ||
    typeof value.id !== "string" ||
    !isRevision(value.revision) ||
    !["draft", "confirmed"].includes(String(value.status))
  )
    return false;
  if (
    ![value.name, value.description, value.deliverable].every(
      (entry) => typeof entry === "string",
    ) ||
    !strings(value.memberIds)
  )
    return false;
  if (
    ![value.baseVersionNumber, value.lastConfirmedRevision, value.lastConfirmedVersionNumber].every(
      nullableRevision,
    )
  )
    return false;
  if (
    !Array.isArray(value.inputFields) ||
    !value.inputFields.every(
      (field) =>
        isObject(field) &&
        [field.key, field.label, field.description].every((entry) => typeof entry === "string") &&
        ["shortText", "longText", "file"].includes(String(field.kind)) &&
        typeof field.required === "boolean",
    )
  )
    return false;
  if (
    value.materials !== undefined &&
    (!Array.isArray(value.materials) ||
      !value.materials.every(
        (material) =>
          isObject(material) &&
          typeof material.id === "string" &&
          typeof material.fileName === "string",
      ))
  )
    return false;
  return (
    Array.isArray(value.steps) &&
    value.steps.every((step) => {
      if (
        !isObject(step) ||
        ![step.id, step.title, step.ownerId].every((entry) => typeof entry === "string") ||
        !["execution", "humanReview"].includes(String(step.mode)) ||
        !strings(step.dependsOn)
      )
        return false;
      if (
        !isObject(step.position) ||
        !Number.isFinite(step.position.x) ||
        !Number.isFinite(step.position.y) ||
        !isObject(step.config)
      )
        return false;
      const config = step.config;
      return (
        [config.prompt, config.outputKey, config.outputLabel, config.tools, config.model].every(
          (entry) => typeof entry === "string",
        ) &&
        typeof config.tokens === "number" &&
        Number.isFinite(config.tokens) &&
        Array.isArray(config.inputRefs) &&
        config.inputRefs.every(
          (ref) =>
            isObject(ref) &&
            (ref.kind === "dispatch"
              ? typeof ref.fieldKey === "string"
              : ref.kind === "step" && typeof ref.stepId === "string"),
        )
      );
    })
  );
}
