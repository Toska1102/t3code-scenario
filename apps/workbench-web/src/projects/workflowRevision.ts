import type { createWorkflowHttpClient } from "../workflows/workflowHttpClient";

export async function startWorkflowRevision(
  client: ReturnType<typeof createWorkflowHttpClient>,
  workflowId: string,
  version: number,
) {
  const current = await client.loadDraft(workflowId);
  if (
    current.status === "draft" &&
    !window.confirm(`从 v${version} 开始修订会替换已保存的草稿「${current.name}」。确定继续吗？`)
  ) {
    throw new Error("已保留当前草稿。");
  }
  return client.startRevision(workflowId, version);
}
