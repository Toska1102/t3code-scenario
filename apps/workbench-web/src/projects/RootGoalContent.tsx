import type { ReactNode } from "react";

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

export function rootStatus(status: string): string {
  const statuses: Record<string, string> = {
    pending: "等待派发",
    queued: "排队中",
    planning: "根节点规划中",
    dispatching: "派发中",
    running: "执行中",
    waiting_input: "等待补充信息",
    awaiting_input: "等待补充信息",
    waiting_review: "等待人工评审",
    awaiting_review: "等待人工评审",
    blocked: "需要处理",
    failed: "执行失败",
    saving_result: "正在保存正式结果",
    completed: "已完成",
    succeeded: "已成功",
    cancelled: "已取消",
    skipped: "已跳过",
    approved: "评审通过",
  };
  return statuses[status] ?? status;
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
  if (value === null || value === undefined || value === "")
    return <span className="product-muted">尚无记录</span>;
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
      <span className="product-muted">无</span>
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
                  打开文件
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
