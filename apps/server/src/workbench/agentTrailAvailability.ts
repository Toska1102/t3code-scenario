import type { TaskDetailSnapshot } from "@t3tools/contracts";

export function agentTrailAvailability(
  reasonCode: NonNullable<TaskDetailSnapshot["agentTrail"]["reasonCode"]>,
): TaskDetailSnapshot["agentTrail"] {
  return {
    available: false,
    reasonCode,
    reason: {
      unlinked: "AgentTrail 暂无可关联的步骤回合；任务与评审仍可查看。",
      remote: "AgentTrail 无法读取远程环境的活动；任务与评审仍可查看。",
      not_connected: "AgentTrail 外部活动源未接入；任务、T3 记录和评审仍可查看。",
    }[reasonCode],
  };
}
