import type {
  FirstDispatchRequest,
  ManualDispatchRequest,
  ManualDispatchSourceMaterials,
} from "@t3tools/contracts";
import { workflowApiPath } from "../../../../packages/workbench-contracts/src/workflow/api";
import type { FirstDispatchPreview } from "../../../../packages/workbench-contracts/src/workflow/dispatch";
import { workbenchFetch } from "../http";
import { readResponse } from "../projects/productClient";
import { workflowReplayHeaders } from "../projects/workflowReplay";

export type ManualDispatchInput = typeof ManualDispatchRequest.Type;
export type FirstDispatchInput = typeof FirstDispatchRequest.Type;

const firstDispatchPath = (projectId: string, workflowId: string) =>
  `${workflowApiPath(projectId, workflowId)}/first-dispatch`;

export async function loadFirstDispatch(
  projectId: string,
  workflowId: string,
  signal: AbortSignal,
) {
  return readResponse<FirstDispatchPreview>(
    await workbenchFetch(firstDispatchPath(projectId, workflowId), { signal, cache: "no-store" }),
  );
}

export function dispatchDraft(
  projectId: string,
  workflowId: string,
  input: FirstDispatchInput,
  signal: AbortSignal,
  requestReplayScope?: string,
) {
  return submit(firstDispatchPath(projectId, workflowId), input, signal, requestReplayScope);
}

function dispatchPath(projectId: string, workflowId: string, version: string) {
  return `/api/workbench/projects/${encodeURIComponent(projectId)}/workflows/${encodeURIComponent(workflowId)}/versions/${encodeURIComponent(version)}/dispatch`;
}

export async function loadDispatchSource(
  projectId: string,
  workflowId: string,
  version: string,
  taskId: string,
  signal: AbortSignal,
) {
  return readResponse<ManualDispatchSourceMaterials>(
    await workbenchFetch(
      `${dispatchPath(projectId, workflowId, version)}/source?${new URLSearchParams({ taskId })}`,
      {
        signal,
        cache: "no-store",
      },
    ),
  );
}

export async function dispatchWorkflow(
  projectId: string,
  workflowId: string,
  version: string,
  input: ManualDispatchInput,
  signal?: AbortSignal,
) {
  if (!/^[1-9]\d*$/.test(version) || !Number.isSafeInteger(Number(version)))
    throw new Error("请先确认工作流，再派发此版本。");
  return submit(dispatchPath(projectId, workflowId, version), input, signal);
}

async function submit(
  path: string,
  input: FirstDispatchInput | ManualDispatchInput,
  signal?: AbortSignal,
  requestReplayScope?: string,
) {
  const receipt = await readResponse<{ taskId: string; runId: string }>(
    await workbenchFetch(path, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: workflowReplayHeaders(requestReplayScope),
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    }),
  );
  if (
    typeof receipt.taskId !== "string" ||
    !receipt.taskId.trim() ||
    typeof receipt.runId !== "string" ||
    !receipt.runId.trim()
  )
    throw new Error("派发回执不完整，请重试以找回同一任务。");
  return receipt;
}
