import type { Translate } from "../i18n/runtime";
import type { createWorkflowHttpClient } from "../workflows/workflowHttpClient";

export async function startWorkflowRevision(
  client: ReturnType<typeof createWorkflowHttpClient>,
  workflowId: string,
  version: number,
  t?: Translate,
) {
  const current = await client.loadDraft(workflowId);
  if (current.status === "draft") {
    const message =
      t?.(
        "从 v{version} 开始修订会替换已保存的草稿「{name}」。确定继续吗？",
        "Starting a revision from v{version} replaces the saved draft {name}. Continue?",
        { version, name: current.name },
      ) ?? `从 v${version} 开始修订会替换已保存的草稿「${current.name}」。确定继续吗？`;
    if (!window.confirm(message))
      throw new Error(t?.("已保留当前草稿。", "The current draft was kept.") ?? "已保留当前草稿。");
  }
  return client.startRevision(workflowId, version);
}
