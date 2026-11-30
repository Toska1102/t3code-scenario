import * as Schema from "effect/Schema";
import type { TaskDetailAttemptEvidence, TaskDetailSnapshot } from "./workbenchTaskDetail.ts";

export interface WorkbenchGoalStepActivity extends TaskDetailAttemptEvidence {}

const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100_000));
const requestId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

export const GOAL_EXECUTOR_NAME = "workbench-root-goal";
export const GOAL_EXECUTOR_VERSION = 1;
export const WorkbenchGoalExecution = Schema.Struct({
  executorName: Schema.String,
  executorVersion: Schema.Number,
  workflowVersionId: Schema.optional(Schema.String),
  runId: Schema.optional(Schema.String),
});
export const WorkbenchGoalRunPayload = Schema.Struct({
  taskId: Schema.String,
  projectId: Schema.String,
  ownerId: Schema.String,
  key: Schema.String,
});

export const WorkbenchGoalMaterialIds = Schema.Array(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
).check(Schema.isMaxLength(20));
const materialIds = Schema.optional(WorkbenchGoalMaterialIds);
const reviewRuleRef = Schema.Struct({ ownerNodeId: Schema.String, ruleId: Schema.String });
const reviewRuleRefs = Schema.Array(reviewRuleRef).check(Schema.isMaxLength(32));
export const WorkbenchGoalReviewRequirements = Schema.Struct({
  teamId: Schema.String,
  rules: reviewRuleRefs,
});
export type WorkbenchGoalReviewRequirements = typeof WorkbenchGoalReviewRequirements.Type;
const reviewRequirements = Schema.optional(WorkbenchGoalReviewRequirements);
export const SubmitWorkbenchGoal = Schema.Struct({
  goal: text,
  requestId,
  materialIds,
  reviewRequirements,
});
export const SendWorkbenchGoalMessage = Schema.Struct({ text, requestId, materialIds });
export const SendWorkbenchDirectGoalMessage = Schema.Struct({
  ...SendWorkbenchGoalMessage.fields,
  reviewRequirements,
});
const goalReviewRuleIds = Schema.optional(
  Schema.Array(Schema.String).check(Schema.isMaxLength(32)),
);
export const WorkbenchGoalPlan = Schema.Struct({
  message: text,
  needsInput: Schema.Boolean,
  steps: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      nodeId: Schema.String,
      input: text,
      dependsOn: Schema.Array(Schema.String),
      expectedOutput: text,
      taskType: Schema.String,
      reviewRuleIds: goalReviewRuleIds,
      reviewRules: Schema.optional(reviewRuleRefs),
    }),
  ).check(Schema.isMaxLength(64)),
});
export type WorkbenchGoalPlan = typeof WorkbenchGoalPlan.Type;

export const WorkbenchPinnedGoalPlan = Schema.Struct({
  versionId: Schema.String,
  organizationRevision: Schema.Number,
  reviewRequirements,
  steps: WorkbenchGoalPlan.fields.steps,
});
export type WorkbenchPinnedGoalPlan = typeof WorkbenchPinnedGoalPlan.Type;

export const WorkbenchGoalLeafResult = Schema.Struct({ needsInput: Schema.Boolean, text });
export const WorkbenchGoalExecutionAnswers = Schema.Struct({
  message: text,
  answers: Schema.Array(Schema.Struct({ stepId: Schema.String, input: text })),
});

export const WorkbenchGoalMessage = Schema.Struct({
  id: Schema.String,
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  actorId: Schema.String,
  materialIds,
  reviewRequirements,
});
export type WorkbenchGoalMessage = typeof WorkbenchGoalMessage.Type;

export const ManualRootConversationSnapshot = Schema.Struct({
  taskId: Schema.String,
  conversation: Schema.Array(WorkbenchGoalMessage),
  replyPending: Schema.Boolean,
  error: Schema.optional(Schema.String),
});
export type ManualRootConversationSnapshot = typeof ManualRootConversationSnapshot.Type;

export const WorkbenchGoalSnapshot = Schema.Struct({
  taskId: Schema.String,
  execution: Schema.optional(WorkbenchGoalExecution),
  teamId: Schema.optional(Schema.String),
  goal: Schema.String,
  materialIds,
  reviewRequirements,
  canEditReviewRequirements: Schema.optional(Schema.Boolean),
  status: Schema.Literals([
    "queued",
    "planning",
    "running",
    "waiting_input",
    "waiting_review",
    "failed",
    "cancelled",
    "saving",
    "pending_delivery",
    "completed",
  ]),
  message: Schema.String,
  replyPending: Schema.optional(Schema.Boolean),
  conversation: Schema.optional(Schema.Array(WorkbenchGoalMessage)),
  result: Schema.NullOr(Schema.Struct({ id: Schema.String, text: Schema.String })),
  steps: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      nodeId: Schema.String,
      input: Schema.String,
      dependsOn: Schema.Array(Schema.String),
      expectedOutput: Schema.String,
      taskType: Schema.String,
      reviewRuleIds: goalReviewRuleIds,
      reviewRules: Schema.optional(reviewRuleRefs),
      status: Schema.Literals([
        "pending",
        "running",
        "succeeded",
        "failed",
        "cancelled",
        "waiting_review",
        "waiting_input",
      ]),
      attempt: Schema.Number,
      clarifications: Schema.optional(
        Schema.Array(Schema.Struct({ question: text, answer: text, requestId })),
      ),
      output: Schema.optional(Schema.String),
      message: Schema.optional(Schema.String),
    }),
  ),
});
export type WorkbenchGoalSnapshot = typeof WorkbenchGoalSnapshot.Type;
export type WorkbenchGoalDetail = WorkbenchGoalSnapshot & { readonly detail?: TaskDetailSnapshot };
