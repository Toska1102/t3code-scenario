import type { ReactNode } from "react";
import { useCopy } from "../i18n/LanguageProvider";
import { translator, type Translate } from "../i18n/runtime";

const pencil = translator("zh");

const labels: Record<string, string> = {
  stepId: "子任务编号",
  id: "编号",
  title: "标题",
  name: "名称",
  status: "状态",
  executor: "执行岗位",
  nodeId: "岗位编号",
  input: "输入",
  inputs: "输入",
  dependsOn: "依赖",
  expectedOutput: "预期产出",
  output: "产出",
  result: "结果",
  attempt: "尝试编号",
  attemptId: "尝试编号",
  content: "正文",
  text: "内容",
  message: "说明",
  url: "文件链接",
  downloadUrl: "下载链接",
};

const statuses: ReadonlyMap<string, readonly [string, string]> = new Map([
  ["pending", ["等待派发", "Waiting for dispatch"]],
  ["queued", ["排队中", "Queued"]],
  ["planning", ["根节点规划中", "Root agent is planning"]],
  ["dispatching", ["派发中", "Dispatching"]],
  ["running", ["执行中", "Running"]],
  ["waiting_input", ["等待补充信息", "Waiting for input"]],
  ["awaiting_input", ["等待补充信息", "Waiting for input"]],
  ["waiting_review", ["等待人工评审", "Waiting for human review"]],
  ["awaiting_review", ["等待人工评审", "Waiting for human review"]],
  ["blocked", ["需要处理", "Needs attention"]],
  ["failed", ["执行失败", "Execution failed"]],
  ["saving", ["正在保存正式结果", "Saving formal results"]],
  ["saving_result", ["正在保存正式结果", "Saving formal results"]],
  ["pending_delivery", ["待保存正式结果", "Waiting to save formal results"]],
  ["completed", ["已完成", "Completed"]],
  ["succeeded", ["已成功", "Succeeded"]],
  ["cancelled", ["已取消", "Cancelled"]],
  ["skipped", ["已跳过", "Skipped"]],
  ["approved", ["评审通过", "Review approved"]],
]);

export function rootStatus(status: string, t: Translate = pencil): string {
  const copy = statuses.get(status);
  return copy ? t(...copy) : status;
}

export function hasSavedResult(result: unknown): boolean {
  if (typeof result === "string") return result.trim().length > 0;
  if (Array.isArray(result)) return result.some(hasSavedResult);
  return (
    result !== null && typeof result === "object" && Object.values(result).some(hasSavedResult)
  );
}

export function isRootSuccess(status: string): boolean {
  return status === "completed" || status === "succeeded";
}

export function rootContentEntries(values: readonly unknown[]) {
  const occurrences = new Map<string, number>();
  return values.map((value) => {
    const identity =
      value && typeof value === "object" && "stepId" in value
        ? String(value.stepId)
        : JSON.stringify(value);
    const count = occurrences.get(identity) ?? 0;
    occurrences.set(identity, count + 1);
    return { key: JSON.stringify([identity, count]), value };
  });
}

function contentLink(value: string): string | undefined {
  try {
    const url = new URL(value, window.location.href);
    if (url.protocol === "https:" || url.protocol === "http:") return url.href;
  } catch {}
  return undefined;
}

export function RootGoalContent({ value }: { value: unknown }): ReactNode {
  const t = useCopy();
  if (value === null || value === undefined || value === "")
    return <span className="product-muted">{t("尚无记录", "No record yet")}</span>;
  if (typeof value !== "object") return <p className="root-goal-copy">{String(value)}</p>;
  if (Array.isArray(value))
    return value.length ? (
      <ul className="root-goal-values">
        {rootContentEntries(value).map((entry) => (
          <li key={entry.key}>
            <RootGoalContent value={entry.value} />
          </li>
        ))}
      </ul>
    ) : (
      <span className="product-muted">{t("无", "None")}</span>
    );
  return (
    <dl className="root-goal-fields">
      {Object.entries(value).map(([field, content]) => {
        const href =
          (field === "url" || field === "downloadUrl") && typeof content === "string"
            ? contentLink(content)
            : undefined;
        return (
          <div key={field}>
            <dt>{labels[field] ?? field}</dt>
            <dd>
              {href ? (
                <a className="product-button" href={href} target="_blank" rel="noopener noreferrer">
                  {t("打开文件", "Open file")}
                </a>
              ) : field === "status" && typeof content === "string" ? (
                rootStatus(content)
              ) : (
                <RootGoalContent value={content} />
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
