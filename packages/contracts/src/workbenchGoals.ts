import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type {
  TaskDetailAttemptEvidence,
  TaskDetailHistoryPage,
  TaskDetailSnapshot,
} from "./workbenchTaskDetail.ts";

export interface WorkbenchGoalStepActivity extends TaskDetailAttemptEvidence {
  readonly roleMemory?: { readonly revision: number; readonly entryIds: readonly string[] };
}

export interface WorkbenchGoalStepHistoryPage extends TaskDetailHistoryPage {
  readonly attemptDetails?: {
    readonly input?: string;
    readonly sentInput?: string;
    readonly planVersionId?: string;
    readonly handoff?: typeof WorkbenchGoalHandoffPreview.Type;
    readonly output?: string;
    readonly failureSummary?: string;
  };
}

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
  purpose: Schema.optional(Schema.Literals(["planning", "start"])),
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
const draftText = Schema.String.check(Schema.isMaxLength(20_000));
export const WorkbenchGoalDraft = Schema.Struct({
  goal: draftText,
  audience: Schema.optional(draftText),
  materialScope: Schema.optional(draftText),
  deliverable: Schema.optional(draftText),
  acceptance: Schema.optional(draftText),
  materialIds,
});
export type WorkbenchGoalDraft = typeof WorkbenchGoalDraft.Type;
export const CreateWorkbenchGoalDraft = Schema.Struct({ ...WorkbenchGoalDraft.fields, requestId });
export const StartWorkbenchGoal = Schema.Struct({ requestId, planVersionId: Schema.String });
export type StartWorkbenchGoal = typeof StartWorkbenchGoal.Type;
const startConfirmation = Schema.Struct({ ...StartWorkbenchGoal.fields, actorId: Schema.String });
export const SendWorkbenchGoalMessage = Schema.Struct({ text, requestId, materialIds });
export const SendWorkbenchDirectGoalMessage = Schema.Struct({
  ...SendWorkbenchGoalMessage.fields,
  // Opt-in: these files belong to this message's turn only and never become task materials.
  messageScopedMaterials: Schema.optional(Schema.Literal(true)),
  reviewRequirements,
  focus: Schema.optional(Schema.Struct({ stepId: Schema.String, attempt: Schema.Int })),
});
const goalReviewRuleIds = Schema.optional(
  Schema.Array(Schema.String).check(Schema.isMaxLength(32)),
);
export const RequestWorkbenchGoalAdjustment = Schema.Struct({
  requestId,
  action: Schema.Literals(["retry", "redo", "replan"]),
  stepId: Schema.String,
  attempt: Schema.Int,
  nodeId: Schema.String,
  planVersionId: Schema.String,
  text,
  clarifies: Schema.optional(requestId),
});
export type RequestWorkbenchGoalAdjustment = typeof RequestWorkbenchGoalAdjustment.Type;

export const RequestWorkbenchTaskChange = Schema.Struct({
  requestId,
  text,
  // Explicitly promoted attachments become task materials for the new version.
  materialIds,
  // Message-only attachments the root may read while planning this change.
  planningMaterialIds: materialIds,
});
export type RequestWorkbenchTaskChange = typeof RequestWorkbenchTaskChange.Type;

export const CancelWorkbenchTaskChange = Schema.Struct({ requestId });
export type CancelWorkbenchTaskChange = typeof CancelWorkbenchTaskChange.Type;

const taskReplanStepIds = Schema.Array(Schema.String).check(Schema.isMaxLength(64));
export const WorkbenchTaskReplanChanges = Schema.Struct({
  added: taskReplanStepIds,
  removed: taskReplanStepIds,
  changed: Schema.Array(
    Schema.Struct({ stepId: Schema.String, fields: Schema.Array(Schema.String) }),
  ).check(Schema.isMaxLength(64)),
  materialsAdded: WorkbenchGoalMaterialIds,
  materialsRemoved: WorkbenchGoalMaterialIds,
});
export type WorkbenchTaskReplanChanges = typeof WorkbenchTaskReplanChanges.Type;

export const WorkbenchTaskReplanPreview = Schema.Struct({
  revision: Schema.Int,
  status: Schema.Literals(["planning", "ready", "failed"]),
  planVersionId: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  changes: Schema.optional(WorkbenchTaskReplanChanges),
});
export type WorkbenchTaskReplanPreview = typeof WorkbenchTaskReplanPreview.Type;

export const WorkbenchTaskReplanConfirmation = Schema.Struct({
  requestId,
  planVersionId: Schema.String,
  actorId: Schema.String,
  confirmedAt: Schema.String,
  launch: Schema.Literals(["stopping", "starting", "started", "failed"]),
  roundKey: Schema.optional(Schema.String),
  oldRunId: Schema.optional(Schema.String),
  failure: Schema.optional(Schema.String),
});
export type WorkbenchTaskReplanConfirmation = typeof WorkbenchTaskReplanConfirmation.Type;

export const WorkbenchTaskReplan = Schema.Struct({
  replanId: Schema.String,
  requestId,
  text,
  revisions: Schema.Int,
  acceptedAt: Schema.String,
  // The round status restored if the replan is cancelled.
  pausedFrom: Schema.Literals([
    "queued",
    "planning",
    "running",
    "replanning",
    "waiting_input",
    "waiting_review",
  ]),
  pause: Schema.Literals(["pausing", "paused"]),
  /** The accepted restore request, while the pause still waits for stop proof. */
  restore: Schema.optional(Schema.Struct({ requestId, requestedAt: Schema.String })),
  preview: Schema.optional(WorkbenchTaskReplanPreview),
  confirmation: Schema.optional(WorkbenchTaskReplanConfirmation),
  materialIds,
  planningMaterialIds: Schema.optional(WorkbenchGoalMaterialIds),
  pausedRunId: Schema.optional(Schema.String),
  pausedMaterialIds: Schema.optional(WorkbenchGoalMaterialIds),
});
export type WorkbenchTaskReplan = typeof WorkbenchTaskReplan.Type;

export const ConfirmWorkbenchTaskChange = Schema.Struct({
  requestId,
  planVersionId: Schema.String,
});
export type ConfirmWorkbenchTaskChange = typeof ConfirmWorkbenchTaskChange.Type;

export const WorkbenchTaskRound = Schema.Struct({
  roundId: Schema.String,
  planVersionId: Schema.String,
  runId: Schema.optional(Schema.String),
  // Stable display ordinal assigned when the round ended; never renumbers with history caps.
  ordinal: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  endedAt: Schema.String,
  reason: Schema.Literals(["replanned"]),
});
export type WorkbenchTaskRound = typeof WorkbenchTaskRound.Type;

// A human sign-off captured on an archived round; read-only history of a finished review.
export const WorkbenchGoalRoundSignOff = Schema.Struct({
  stepId: Schema.String,
  attempt: Schema.Int.check(Schema.isGreaterThan(0)),
  status: Schema.Literals(["approved", "returned", "invalidated"]),
  reviewerId: Schema.String,
  decidedAt: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
});
export type WorkbenchGoalRoundSignOff = typeof WorkbenchGoalRoundSignOff.Type;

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
  materialIds: Schema.optional(WorkbenchGoalMaterialIds),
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
  blockId: Schema.optional(Schema.String),
  sourceRevision: Schema.optional(Schema.Int),
  version: Schema.optional(Schema.Literal(2)),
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
export const ReadWorkbenchGoalEvidence = Schema.Struct({
  ...WorkbenchGoalEvidenceRequest.fields,
  historical: Schema.optional(
    Schema.Struct({
      stepId: Schema.String,
      attempt: WorkbenchGoalEvidenceReference.fields.attempt,
    }),
  ),
});
export type ReadWorkbenchGoalEvidence = typeof ReadWorkbenchGoalEvidence.Type;

export interface WorkbenchGoalEvidenceRead {
  readonly reference: WorkbenchGoalEvidenceReference;
  readonly range: { readonly start: number; readonly end: number };
  readonly text: string;
  readonly omittedBefore: boolean;
  readonly omittedAfter: boolean;
}
// Models can spell the omitted material ID of a paragraph reference as null.
const leafDependencyReference = Schema.Struct({
  ...WorkbenchGoalEvidenceReference.fields,
  materialId: Schema.optionalKey(Schema.NullOr(Schema.String)).pipe(
    Schema.decodeTo(
      Schema.optionalKey(Schema.String),
      SchemaTransformation.transformOptional<string, string | null>({
        decode: (value) => Option.filter(value, (id): id is string => id !== null),
        encode: (value) => value,
      }),
    ),
  ),
});
const externalEvidenceClaims = [
  Schema.Struct({ kind: Schema.Literal("material"), stance, materialId: Schema.String, quote }),
  Schema.Struct({
    kind: Schema.Literal("dependency"),
    stance,
    reference: leafDependencyReference,
  }),
] as const;
const evidenceClaim = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("own-output"), stance, quote }),
  ...externalEvidenceClaims,
]);
const paragraphEvidenceClaim = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("paragraph"), stance, blockId: Schema.String }),
  ...externalEvidenceClaims,
]);
const block = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  markdown: text,
});
export type WorkbenchGoalBlock = typeof block.Type;
const handoff = Schema.Struct({
  version: Schema.optional(Schema.Literal(2)),
  recoveredFromAttempt: Schema.optional(Schema.Int),
  question: Schema.String,
  ...evidenceSummary,
  evidence: Schema.Array(
    Schema.Struct({ stance, quote: text, reference: WorkbenchGoalEvidenceReference }),
  ),
});
export type WorkbenchGoalHandoff = typeof handoff.Type;
export const WorkbenchGoalHandoffPreview = Schema.Struct({
  ...handoff.fields,
  evidence: Schema.Array(
    Schema.Struct({
      stance,
      reference: WorkbenchGoalEvidenceReference,
      quote: Schema.optional(text),
    }),
  ),
});
const paragraphDelivery = Schema.Struct({
  version: Schema.Literal(2),
  needsInput: Schema.Literal(false),
  blocks: Schema.Array(block).check(Schema.isMinLength(1)),
  handoff: Schema.Struct({
    ...evidenceSummary,
    evidence: Schema.Array(paragraphEvidenceClaim).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(12),
    ),
  }),
});
const evidenceRequests = Schema.Array(WorkbenchGoalEvidenceRequest).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4),
);
const submitDelivery = Schema.Struct({
  ...paragraphDelivery.fields,
  action: Schema.optional(Schema.Literal("submit_delivery")),
});
const requestClarification = Schema.Struct({
  needsInput: Schema.Literal(true),
  text,
  action: Schema.optional(Schema.Literal("request_clarification")),
});
const readEvidence = Schema.Struct({
  needsInput: Schema.Literal(false),
  text,
  evidenceRequests,
  action: Schema.optional(Schema.Literal("read_evidence")),
  version: Schema.optional(Schema.Literal(2)),
});

export const WorkbenchGoalLeafFinalSubmission = Schema.Union([
  submitDelivery,
  requestClarification,
]);
export const WorkbenchGoalLeafSubmission = Schema.Union([
  submitDelivery,
  requestClarification,
  readEvidence,
]);
const legacyLeafDelivery = Schema.Struct({
  needsInput: Schema.Boolean,
  text,
  handoff: Schema.optional(
    Schema.Struct({
      ...evidenceSummary,
      evidence: Schema.Array(evidenceClaim).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
    }),
  ),
});
export const WorkbenchGoalLeafFinalResult = Schema.Union([
  submitDelivery,
  requestClarification,
  legacyLeafDelivery,
]);
export const WorkbenchGoalLeafResult = Schema.Union([
  submitDelivery,
  requestClarification,
  readEvidence,
  Schema.Struct({
    ...legacyLeafDelivery.fields,
    evidenceRequests: Schema.optional(evidenceRequests),
  }),
]);
export const WorkbenchGoalExecutionAnswers = Schema.Struct({
  message: text,
  answers: Schema.Array(Schema.Struct({ stepId: Schema.String, input: text })),
});

export const WorkbenchGoalMessage = Schema.Struct({
  id: Schema.String,
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  actorId: Schema.String,
  // Delivery provenance on recorded formal results; older messages stay valid without it.
  resultProvenance: Schema.optional(
    Schema.Struct({
      planVersionId: Schema.optional(Schema.String),
      attempts: Schema.optional(
        Schema.Array(Schema.Struct({ stepId: Schema.String, attempt: Schema.Number })),
      ),
    }),
  ),
  materialIds,
  reviewRequirements,
  step: Schema.optional(Schema.Struct({ id: Schema.String, attempt: Schema.Number })),
  // Awaiting-start preview card: names the exact plan version it previewed.
  preview: Schema.optional(Schema.Struct({ planVersionId: Schema.String })),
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
  draft: Schema.optional(WorkbenchGoalDraft),
  startConfirmation: Schema.optional(startConfirmation),
  status: Schema.Literals([
    "draft",
    "awaiting_start",
    "queued",
    "planning",
    "running",
    "replanning",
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
  taskReplan: Schema.optional(WorkbenchTaskReplan),
  replanProgress: Schema.optional(
    Schema.Literals(["stopping", "starting", "started", "dispatched", "running", "failed"]),
  ),
  // Read-only identity of rounds the current one replaced, newest first.
  rounds: Schema.optional(Schema.Array(WorkbenchTaskRound)),
  adjustmentProgress: Schema.optional(
    Schema.Struct({
      requestId,
      stepId: Schema.String,
      attempt: Schema.Int,
      status: Schema.Literals(["queued", "confirmed", "dispatched", "running"]),
    }),
  ),
  // First-plan launch after confirmation, until any step settles.
  launchProgress: Schema.optional(
    Schema.Literals(["confirmed", "started", "dispatched", "running"]),
  ),
  originalPlanVersionId: Schema.optional(Schema.String),
  // A reconstructed ended round that predates the frozen archive. `legacy` means its run
  // evidence was irrecoverable; `reconstructed` means attempts came from persisted provenance.
  roundHistory: Schema.optional(Schema.Literals(["legacy", "reconstructed"])),
  // Read-only sign-offs recorded while the selected round was current.
  roundSignOffs: Schema.optional(Schema.Array(WorkbenchGoalRoundSignOff)),
  adjustmentQuestion: Schema.optional(
    Schema.Struct({
      request: RequestWorkbenchGoalAdjustment,
      message: text,
    }),
  ),
  directAnswer: Schema.optional(Schema.Literal(true)),
  conversation: Schema.optional(Schema.Array(WorkbenchGoalMessage)),
  result: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      text: Schema.String,
      // Delivery provenance on new results; older saves stay valid without it.
      planVersionId: Schema.optional(Schema.String),
      attempts: Schema.optional(
        Schema.Array(Schema.Struct({ stepId: Schema.String, attempt: Schema.Number })),
      ),
    }),
  ),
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
      handoff: Schema.optional(WorkbenchGoalHandoffPreview),
      message: Schema.optional(Schema.String),
    }),
  ),
});
export type WorkbenchGoalSnapshot = typeof WorkbenchGoalSnapshot.Type;
export type WorkbenchGoalDetail = WorkbenchGoalSnapshot & { readonly detail?: TaskDetailSnapshot };
