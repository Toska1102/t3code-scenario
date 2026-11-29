import { useState } from "react";
import { useCopy } from "../i18n/LanguageProvider";
import { productClient } from "./productClient";
import { useResource } from "./useResource";

export function WorkflowRuntimeSetup() {
  const t = useCopy();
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
        {t("重新读取工作流设置", "Reload workflow settings")}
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
    <section
      className="product-card"
      aria-label={t("工作流执行设置", "Workflow execution settings")}
    >
      <p>
        {t(
          "此设备尚未启用工作流执行。启用后可提交目标和手动派发任务。",
          "Enable workflow execution on this device to submit goals and manually dispatch tasks.",
        )}
      </p>
      <button type="button" className="product-button" disabled={saving} onClick={enable}>
        {saving ? t("正在启用…", "Enabling…") : t("启用工作流执行", "Enable workflow execution")}
      </button>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
