import { useState } from "react";
import { productClient } from "./productClient";
import { useResource } from "./useResource";

export function WorkflowRuntimeSetup() {
  const { resource, retry } = useResource(productClient.workflowRuntime);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  if (
    resource.status === "loading" ||
    (resource.status === "ready" && resource.value.workflowsEnabled)
  )
    return null;
  if (resource.status === "failed")
    return (
      <button className="product-button" onClick={retry}>
        重新读取工作流设置
      </button>
    );
  async function enable() {
    setSaving(true);
    setError("");
    try {
      await productClient.enableWorkflowRuntime();
      retry();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法启用工作流执行，请重试。");
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="product-card" aria-label="工作流执行设置">
      <p>此设备尚未启用工作流执行。启用后可提交目标和手动派发任务。</p>
      <button type="button" className="product-button" disabled={saving} onClick={enable}>
        {saving ? "正在启用…" : "启用工作流执行"}
      </button>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
