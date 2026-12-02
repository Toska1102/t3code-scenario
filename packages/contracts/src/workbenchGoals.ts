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
export const RequestWorkbenchGoalAdjustment = Schema.Struct({
  requestId,
  action: Schema.Literals(["redo", "replan"]),
  stepId: Schema.String,
  attempt: Schema.Int,
  nodeId: Schema.String,
  planVersionId: Schema.String,
  text,
  clarifies: Schema.optional(requestId),
});
export type RequestWorkbenchGoalAdjustment = typeof RequestWorkbenchGoalAdjustment.Type;

export const WorkbenchGoalAdjustmentScope = Schema.Struct({
  requestId,
  action: RequestWorkbenchGoalAdjustment.fields.action,
  nodeId: Schema.String,
  planVersionId: Schema.String,
  resultingPlanVersionId: Schema.optional(Schema.String),
  affectedStepIds: Schema.Array(Schema.String),
});
export type WorkbenchGoalAdjustmentScope = typeof WorkbenchGoalAdjustmentScope.Type;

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

const evidenceNotes = Schema.Array(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
).check(Schema.isMaxLength(12));
const evidenceSummary = {
  conclusions: evidenceNotes,
  measurements: evidenceNotes,
  unresolved: evidenceNotes,
};
const stance = Schema.Literals(["supports", "opposes"]);
const quote = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000));
const offset = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100_000_000 }));
export const WorkbenchGoalEvidenceReference = Schema.Struct({
  projectId: Schema.String,
  taskId: Schema.String,
  stepId: Schema.String,
  attempt: Schema.Int.check(Schema.isGreaterThan(0)),
  materialId: Schema.optional(Schema.String),
  digest: Schema.String.check(
    Schema.isMinLength(64),
    Schema.isMaxLength(64),
    Schema.makeFilter((digest) => /^[0-9a-f]{64}$/u.test(digest), { expected: "a SHA-256 digest" }),
  ),
  start: offset,
  end: offset,
});
export type WorkbenchGoalEvidenceReference = typeof WorkbenchGoalEvidenceReference.Type;
export const WorkbenchGoalEvidenceRequest = Schema.Struct({
  reference: WorkbenchGoalEvidenceReference,
  range: Schema.optional(Schema.Struct({ start: offset, end: offset })),
});
export type WorkbenchGoalEvidenceRequest = typeof WorkbenchGoalEvidenceRequest.Type;
export interface WorkbenchGoalEvidenceRead {
  readonly reference: WorkbenchGoalEvidenceReference;
  readonly range: { readonly start: number; readonly end: number };
  readonly text: string;
  readonly omittedBefore: boolean;
  readonly omittedAfter: boolean;
}
const evidenceClaim = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("own-output"), stance, quote }),
  Schema.Struct({ kind: Schema.Literal("material"), stance, materialId: Schema.String, quote }),
  Schema.Struct({
    kind: Schema.Literal("dependency"),
    stance,
    reference: WorkbenchGoalEvidenceReference,
  }),
]);
const handoff = Schema.Struct({
  question: Schema.String,
  ...evidenceSummary,
  evidence: Schema.Array(
    Schema.Struct({ stance, quote, reference: WorkbenchGoalEvidenceReference }),
  ),
});
export type WorkbenchGoalHandoff = typeof handoff.Type;
const handoffPreview = Schema.Struct({
  ...handoff.fields,
  evidence: Schema.Array(
    Schema.Struct({
      stance,
      reference: WorkbenchGoalEvidenceReference,
      quote: Schema.optional(quote),
    }),
  ),
});
export const WorkbenchGoalLeafResult = Schema.Struct({
  needsInput: Schema.Boolean,
  text,
  evidenceRequests: Schema.optional(
    Schema.Array(WorkbenchGoalEvidenceRequest).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  ),
  handoff: Schema.optional(
    Schema.Struct({
      ...evidenceSummary,
      evidence: Schema.Array(evidenceClaim).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
    }),
  ),
});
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
  rootRoleName: Schema.optional(Schema.String),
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
  adjustmentPending: Schema.optional(Schema.Boolean),
  originalPlanVersionId: Schema.optional(Schema.String),
  adjustmentQuestion: Schema.optional(
    Schema.Struct({
      request: RequestWorkbenchGoalAdjustment,
      message: text,
    }),
  ),
  directAnswer: Schema.optional(Schema.Literal(true)),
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
      handoff: Schema.optional(handoffPreview),
      message: Schema.optional(Schema.String),
    }),
  ),
});
export type WorkbenchGoalSnapshot = typeof WorkbenchGoalSnapshot.Type;
export type WorkbenchGoalDetail = WorkbenchGoalSnapshot & { readonly detail?: TaskDetailSnapshot };
