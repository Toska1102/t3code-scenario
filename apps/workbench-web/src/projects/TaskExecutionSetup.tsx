import { useState } from "react";
import { useCopy } from "../i18n/LanguageProvider";
import { productClient } from "./productClient";
import { useResource } from "./useResource";

export function TaskExecutionSetup() {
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
        {t("重新读取任务执行设置", "Reload task execution settings")}
      </button>
    );
  async function enable() {
    setSaving(true);
    setError("");
    try {
      await productClient.enableWorkflowRuntime();
      retry();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法启用任务执行，请重试。");
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="product-card" aria-label={t("任务执行设置", "Task execution settings")}>
      <p>
        {t(
          "启用任务执行后，即可通过项目助手提交目标。",
          "Enable task execution to submit goals through the project assistant.",
        )}
      </p>
      <button type="button" className="product-button" disabled={saving} onClick={enable}>
        {saving ? t("正在启用…", "Enabling…") : t("启用任务执行", "Enable task execution")}
      </button>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
