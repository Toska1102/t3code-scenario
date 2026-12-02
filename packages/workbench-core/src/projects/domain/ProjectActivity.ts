import type { ProjectActivity } from "../../../../workbench-contracts/src/projectActivity.ts";
import { reviewerForSeat } from "../../tasks/workbenchReview.ts";

export interface ActivitySources {
  readonly goals: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly status: string;
    readonly stepCount: number;
    readonly clarifications: ReadonlyArray<{ readonly stepId: string; readonly attempt: number }>;
    readonly teamBlocked: boolean;
  }>;
  readonly tasks: ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly workflowVersionId: string;
    readonly stepCount: number;
  }>;
  readonly workflows: ReadonlyArray<{
    readonly id: string;
    readonly version: string;
    readonly versionId: string | null;
    readonly name: string;
    readonly description: string;
    readonly state: "draft" | "confirmed";
  }>;
  readonly openReviews: ReadonlyArray<{
    readonly taskId: string;
    readonly stepId: string;
    readonly attempt: number;
    readonly assignedReviewerId: string;
  }>;
}

const statusLabels: Readonly<Record<string, string>> = {
  draft: "草稿",
  awaiting_start: "待启动",
  queued: "待规划",
  planning: "规划中",
  running: "执行中",
  waiting_input: "待补充",
  waiting_review: "待评审",
  failed: "失败",
  saving: "保存中",
  pending_delivery: "待保存正式结果",
  completed: "已完成",
  registered: "待执行",
  launched: "执行中",
};

export function buildProjectActivity(
  sources: ActivitySources,
  reviewerId: string,
  localReviewerId?: string,
): ProjectActivity {
  const versions = new Map(
    sources.workflows
      .filter((workflow) => workflow.state === "confirmed")
      .map((workflow) => [workflow.versionId, workflow]),
  );
  const reviewsByTask = new Map<string, ActivitySources["openReviews"][number][]>();
  for (const review of sources.openReviews) {
    const reviews = reviewsByTask.get(review.taskId) ?? [];
    reviews.push(review);
    reviewsByTask.set(review.taskId, reviews);
  }
  function reviewStatus(taskId: string) {
    const reviews = reviewsByTask.get(taskId) ?? [];
    return {
      hasOpenReview: reviews.length > 0,
      pendingReviews: reviews
        .filter(
          (review) => reviewerForSeat(review.assignedReviewerId, localReviewerId) === reviewerId,
        )
        .map(({ stepId, attempt }) => ({ stepId, attempt })),
    };
  }
  return {
    tasks: [
      ...sources.goals.map((goal) => ({
        kind: "goal" as const,
        id: goal.id,
        title: goal.title,
        status: goal.status,
        statusLabel: statusLabels[goal.status] ?? goal.status,
        ...reviewStatus(goal.id),
        clarifications: goal.clarifications,
        teamBlocked: goal.teamBlocked,
        workflow: null,
        plan: goal.stepCount > 0 ? { stepCount: goal.stepCount } : null,
      })),
      ...sources.tasks.map((task) => {
        const workflow = versions.get(task.workflowVersionId);
        return {
          kind: "manual" as const,
          id: task.id,
          title: workflow?.name ?? "手动派发任务",
          status: task.status,
          statusLabel: statusLabels[task.status] ?? task.status,
          ...reviewStatus(task.id),
          clarifications: [],
          teamBlocked: false,
          workflow: workflow
            ? { id: workflow.id, version: workflow.version, name: workflow.name }
            : null,
          plan: { stepCount: task.stepCount },
        };
      }),
    ],
    workflows: sources.workflows.map(({ versionId: _, ...workflow }) => workflow),
  };
}
