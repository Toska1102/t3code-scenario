import type { ManualDispatchRequest, ManualDispatchSourceMaterials } from "@t3tools/contracts";
import { workbenchFetch } from "../http";
import { readResponse } from "../projects/productClient";

export type ManualDispatchInput = typeof ManualDispatchRequest.Type;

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
    await workbenchFetch(`${dispatchPath(projectId, workflowId, version)}/source?${new URLSearchParams({ taskId })}`, {
      signal,
      cache: "no-store",
    }),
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
  const receipt = await readResponse<{ taskId: string; runId: string }>(
    await workbenchFetch(
      dispatchPath(projectId, workflowId, version),
      {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
        ...(signal ? { signal } : {}),
      },
    ),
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
