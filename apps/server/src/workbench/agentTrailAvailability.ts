import type { TaskDetailSnapshot } from "@t3tools/contracts";

export function agentTrailAvailability(
  reasonCode: NonNullable<TaskDetailSnapshot["agentTrail"]["reasonCode"]>,
): TaskDetailSnapshot["agentTrail"] {
  return {
    available: false,
    reasonCode,
    reason: {
      unlinked: "暂无可安全关联到此步骤的 AgentTrail 活动。",
      remote: "AgentTrail 无法读取远程环境的活动；任务与评审仍可查看。",
      not_connected: "无法读取该工作区的本机 AgentTrail 活动。任务、T3 记录和评审仍可查看。",
    }[reasonCode],
  };
}
