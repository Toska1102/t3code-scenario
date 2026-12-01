import {
  isObject,
  workflowApiPath,
  type CreateWorkflowResponse,
  type WorkflowProjectContext,
} from "../../../../packages/workbench-contracts/src/workflow/api.ts";
import type {
  WorkflowDraft,
  WorkflowResult,
  WorkflowVersionRecord,
} from "../../../../packages/workbench-contracts/src/workflow/types.ts";
import type { WorkflowDispatchDefinition } from "../../../../packages/workbench-contracts/src/workflow/dispatch.ts";
import type { WorkflowEditorOperations } from "./WorkflowEditorController.ts";
import type { CreateWorkflowPanelOperations } from "./CreateWorkflowPanelController.ts";
import { workflowReplayHeaders } from "../projects/workflowReplay.ts";
import { LocalizedError } from "../i18n/copy.ts";

export interface WorkflowHttpClientOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  submissionKey?: string;
  requestReplayScope?: string | undefined;
}

export type WorkflowEditorSnapshot = WorkflowProjectContext & {
  draft: WorkflowDraft;
  versions: WorkflowVersionRecord[];
};

export function createWorkflowHttpClient(
  projectId: string,
  options: WorkflowHttpClientOptions = {},
) {
  const transport = options.fetch ?? globalThis.fetch;
  const key =
    options.submissionKey ??
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  const revisions = new Map<string, number>();
  const path = (id?: string) => `${options.baseUrl ?? ""}${workflowApiPath(projectId, id)}`;
  const call = async <Value>(
    url: string,
    method = "GET",
    input?: unknown,
    replayScope?: string,
  ): Promise<Value> => {
    const response = await transport(url, {
      method,
      credentials: "include",
      ...(input === undefined
        ? {}
        : { headers: workflowReplayHeaders(replayScope), body: JSON.stringify(input) }),
    });
    const body: unknown = await response.json();
    if (
      !response.ok &&
      !(
        isObject(body) &&
        body.ok === false &&
        Array.isArray(body.problems) &&
        (replayScope === undefined || response.status < 500)
      )
    ) {
      const detail = isObject(body) && isObject(body.error) ? body.error : undefined;
      const error =
        typeof detail?.message === "string"
          ? new Error(detail.message)
          : LocalizedError.make((t) =>
              t("工作流请求失败，请重试。", "Workflow request failed. Try again."),
            );
      throw Object.assign(error, { code: detail?.code });
    }
    return body as Value;
  };
  const remember = (draft: WorkflowDraft) => {
    revisions.set(draft.id, draft.revision);
    return draft;
  };
  const loadEditor = async (id: string) => {
    const snapshot = await call<WorkflowEditorSnapshot>(path(id));
    remember(snapshot.draft);
    return snapshot;
  };
  const operations = {
    createWorkflowDraft: async (input) => {
      const result = await call<CreateWorkflowResponse>(
        path(),
        "POST",
        { ...input, submissionKey: key },
        options.requestReplayScope,
      );
      if (result?.ok === true && typeof result.value?.id === "string" && result.value.id.trim()) {
        remember(result.value);
        return result;
      }
      if (result?.ok === false && Array.isArray(result.problems) && result.problems.length)
        return result;
      throw new Error("无法读取草稿创建回执，请重试。");
    },
    saveDraft: async (draft) => {
      const result = await call<WorkflowResult<WorkflowDraft>>(path(draft.id), "PUT", { draft });
      if (result.ok) remember(result.value);
      return result;
    },
    confirmDraft: (draft) =>
      call<WorkflowResult<WorkflowVersionRecord>>(`${path(draft.id)}/confirm`, "POST", { draft }),
    generateSteps: (draft) =>
      call<WorkflowResult<string[]>>(`${path(draft.id)}/generate`, "POST", { draft }),
    listHistory: (id: string, beforeVersion?: number) =>
      call<WorkflowVersionRecord[]>(
        `${path(id)}/versions${beforeVersion === undefined ? "" : `?beforeVersion=${beforeVersion}`}`,
      ),
    startRevision: async (id, versionNumber) => {
      const revision = revisions.get(id);
      if (revision === undefined)
        throw LocalizedError.make((t) =>
          t(
            "请先读取工作流再编辑历史版本。",
            "Load the workflow before editing a historical version.",
          ),
        );
      return remember(
        await call<WorkflowDraft>(`${path(id)}/revisions`, "POST", { versionNumber, revision }),
      );
    },
    loadDraft: async (id) => (await loadEditor(id)).draft,
  } satisfies WorkflowEditorOperations & CreateWorkflowPanelOperations;
  return {
    ...operations,
    loadEditor,
    getVersion: (id: string, version: number) =>
      call<WorkflowVersionRecord>(`${path(id)}/versions/${version}`),
    getDispatchForm: (id: string, version: number) =>
      call<WorkflowDispatchDefinition["form"]>(`${path(id)}/versions/${version}/form`),
    getDispatchDefinition: (id: string, version: number) =>
      call<WorkflowDispatchDefinition>(`${path(id)}/versions/${version}/dispatch`),
  };
}
