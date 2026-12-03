import { taskHint } from "../tasks/taskIdentity";
import type { ReactNode } from "react";
import { useCopy } from "../i18n/LanguageProvider";
import type { Translate } from "../i18n/copy";
import { GoalMarkdown } from "./GoalMarkdown";

const labels: ReadonlyMap<string, readonly [string, string]> = new Map([
  ["stepId", ["子任务编号", "Subtask ID"]],
  ["id", ["编号", "ID"]],
  ["title", ["标题", "Title"]],
  ["name", ["名称", "Name"]],
  ["status", ["状态", "Status"]],
  ["executor", ["执行岗位", "Role"]],
  ["nodeId", ["岗位编号", "Role ID"]],
  ["input", ["输入", "Input"]],
  ["inputs", ["输入", "Input"]],
  ["dependsOn", ["依赖", "Dependencies"]],
  ["expectedOutput", ["预期产出", "Expected output"]],
  ["output", ["产出", "Output"]],
  ["result", ["结果", "Results"]],
  ["attempt", ["尝试编号", "Attempt ID"]],
  ["attemptId", ["尝试编号", "Attempt ID"]],
  ["content", ["正文", "Content"]],
  ["text", ["内容", "Content"]],
  ["message", ["说明", "Message"]],
  ["failureSummary", ["失败摘要", "Failure summary"]],
  ["url", ["文件链接", "File link"]],
  ["downloadUrl", ["下载链接", "Download link"]],
]);

const statuses: ReadonlyMap<string, readonly [string, string]> = new Map([
  ["pending", ["等待派发", "Waiting for dispatch"]],
  ["draft", ["草稿", "Draft"]],
  ["awaiting_start", ["待确认启动", "Awaiting start confirmation"]],
  ["queued", ["排队中", "Queued"]],
  ["planning", ["根节点规划中", "Root agent is planning"]],
  ["dispatching", ["派发中", "Dispatching…"]],
  ["running", ["执行中", "Running"]],
  ["launched", ["执行中", "Running"]],
  ["registered", ["待执行", "Pending"]],
  ["waiting_input", ["等待补充信息", "Waiting for input"]],
  ["awaiting_input", ["等待补充信息", "Waiting for input"]],
  ["waiting_review", ["等待人工评审", "Awaiting review"]],
  ["replanning", ["重规划中", "Replanning"]],
  ["awaiting_review", ["等待人工评审", "Awaiting review"]],
  ["blocked", ["需要处理", "Needs attention"]],
  ["failed", ["执行失败", "Failed"]],
  ["saving", ["正在保存正式结果", "Saving results…"]],
  ["saving_result", ["正在保存正式结果", "Saving results…"]],
  ["pending_delivery", ["待保存正式结果", "Waiting to save formal results"]],
  ["completed", ["已完成", "Completed"]],
  ["succeeded", ["已成功", "Succeeded"]],
  ["cancelled", ["已取消", "Cancelled"]],
  ["skipped", ["已跳过", "Skipped"]],
  ["approved", ["评审通过", "Approved"]],
]);

export function rootStatus(status: string, t: Translate, sourceLabel?: string): string {
  const label = statuses.get(status);
  return label ? t(sourceLabel ?? label[0], label[1]) : (sourceLabel ?? status);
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

export function RootGoalContent({
  value,
  markdown = false,
}: {
  value: unknown;
  markdown?: boolean;
}): ReactNode {
  const t = useCopy();
  if (value === null || value === undefined || value === "")
    return <span className="product-muted">{t("尚无记录", "No record yet")}</span>;
  if (markdown && typeof value === "string") return <GoalMarkdown text={value} />;
  if (typeof value !== "object") return <p className="root-goal-copy">{String(value)}</p>;
  if (Array.isArray(value))
    return value.length ? (
      <ul className="root-goal-values">
        {rootContentEntries(value).map((entry) => (
          <li key={entry.key}>
            <RootGoalContent value={entry.value} markdown={markdown} />
          </li>
        ))}
      </ul>
    ) : (
      <span className="product-muted">{t("无", "None")}</span>
    );
  return (
    <dl className="root-goal-fields">
      {Object.entries(value).map(([field, content]) => {
        if (field === "taskId" && typeof content === "string")
          return (
            <div key={field}>
              <dt tabIndex={0} {...taskHint(content)}>
                {t("任务", "Task")}
              </dt>
            </div>
          );
        const label = labels.get(field);
        const href =
          (field === "url" || field === "downloadUrl") && typeof content === "string"
            ? contentLink(content)
            : undefined;
        return (
          <div key={field}>
            <dt>{label ? t(...label) : field}</dt>
            <dd>
              {href ? (
                <a className="product-button" href={href} target="_blank" rel="noopener noreferrer">
                  {t("打开文件", "Open file")}
                </a>
              ) : field === "status" && typeof content === "string" ? (
                rootStatus(content, t)
              ) : (
                <RootGoalContent value={content} markdown={markdown} />
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
