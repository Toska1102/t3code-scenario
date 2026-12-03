import type { WorkbenchGoalSnapshot } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { WorkbenchTaskReviewState } from "../../../../packages/workbench-core/src/tasks/workbenchReviewMemoryStore.ts";
import type { GoalState } from "./WorkbenchGoalStore.ts";
import type { recoverGoalEvidence } from "../../../../packages/workbench-core/src/tasks/application/GoalEvidence.ts";
import { jsonSchemaOf } from "../workflows/workflow.ts";

export const goalOutputSchema = (schema: Schema.Top) => jsonSchemaOf(schema, true);

const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

type GoalStep = WorkbenchGoalSnapshot["steps"][number];

export function goalPlanningReplies(task: GoalState) {
  return task.messages
    .filter((entry) => entry.planningInput)
    .map(({ requestId, text }) => ({ requestId, text }));
}

export function goalStepClarifications(task: GoalState, step: GoalStep) {
  return (step.clarifications ?? []).map(({ requestId, question, answer }) => ({
    requestId,
    question,
    userReply: task.messages.find((entry) => entry.requestId === requestId)?.text,
    routingHint: answer,
  }));
}

export function goalContinuityFacts(
  task: GoalState,
  instructions: string,
  state?: WorkbenchTaskReviewState,
) {
  const facts = [
    { source: "root_instructions", text: `Root instructions: ${instructions}` },
    {
      source: "required_reviews",
      text: `Required reviews: ${jsonText(task.reviewRequirements?.rules ?? [])}`,
    },
    {
      source: "planning_inputs",
      text: `User inputs used in planning: ${jsonText(goalPlanningReplies(task))}`,
    },
  ];
  if (!state && task.status !== "completed") return facts;
  const steps = task.steps.map((step) => ({
    id: step.id,
    attempt: step.attempt,
    status: step.status,
    input: step.input,
    expectedOutput: step.expectedOutput,
    clarifications: goalStepClarifications(task, step),
  }));
  const reviews =
    state?.reviews
      .filter(({ stepId, attempt }) => state.stepRuns[stepId]?.attempt === attempt)
      .map(({ stepId, attempt, status, reason }) => ({ stepId, attempt, status, reason })) ?? [];
  const result = task.result?.text ?? task.pendingResult?.text;
  return [
    ...facts,
    { source: "step_state", text: `Current steps: ${jsonText(steps)}` },
    { source: "reviews", text: `Recorded decisions: ${jsonText(reviews)}` },
    ...(result === undefined
      ? []
      : [
          {
            source: "task_result",
            text: `Task result (${task.result ? "formally delivered" : "pending delivery"}): ${result}`,
          },
        ]),
  ];
}

export function goalContinuityHistory(task: GoalState) {
  const handled = new Set(
    task.messages
      .filter((entry) => entry.handled && !entry.planningInput)
      .map((entry) => `user/${entry.requestId}`),
  );
  return (task.conversation ?? []).filter(
    (entry) =>
      entry.id !== "goal" &&
      entry.id !== task.result?.id &&
      (!entry.id.startsWith("user/") || handled.has(entry.id)),
  );
}

export const goalLeafSections = (input: {
  role: { name: string; responsibility: string; prompt: string };
  goal: string;
  step: GoalStep;
  planningReplies: ReturnType<typeof goalPlanningReplies>;
  clarifications: ReturnType<typeof goalStepClarifications>;
  attempt: number;
  materialIds: readonly string[];
  upstream: readonly unknown[];
  rework?: unknown;
  recovery?: ReturnType<typeof recoverGoalEvidence> | undefined;
  retryReplies: readonly string[];
}) => [
  {
    source: "role_handbook",
    text: `Role: ${input.role.name}\nResponsibility: ${input.role.responsibility}\nInstructions: ${input.role.prompt}`,
  },
  { source: "goal", text: `Original goal: ${input.goal}` },
  {
    source: "step",
    text: `Subtask: ${input.step.id}\nAttempt: ${input.attempt}\nInput: ${input.step.input}\nClarifications: ${jsonText(input.clarifications)}\nExpected output: ${input.step.expectedOutput}`,
  },
  ...(input.planningReplies.length
    ? [
        {
          source: "planning_replies",
          text: `User replies used in planning: ${jsonText(input.planningReplies)}`,
        },
      ]
    : []),
  { source: "dependencies", text: `Upstream outputs: ${jsonText(input.upstream)}` },
  {
    source: "material_ids",
    text: `Authorized attachment IDs (attachment order): ${jsonText(input.materialIds)}. Use kind=material only with an ID from this list. Filenames and URLs are not attachment IDs.`,
  },
  ...(input.rework
    ? [
        {
          source: "rework",
          text: `Review return and rejected output to correct: ${jsonText(input.rework)}`,
        },
      ]
    : []),
  ...(input.recovery
    ? [
        {
          source: "evidence_recovery",
          text: `Rebind the evidence from the saved failed attempt ${input.recovery.attempt}. Use these original paragraphs unchanged and preserve their IDs. For each prior evidence item, in order and with its original stance, cite a source that actually supports it. If an item has no source, return needsInput=true and name its item number and the source needed.${input.retryReplies.length ? `\nUser guidance for this evidence retry: ${jsonText(input.retryReplies)}` : ""}\nSaved paragraphs: ${jsonText(input.recovery.blocks)}\nPrior handoff: ${jsonText(input.recovery.handoff)}`,
        },
      ]
    : []),
  {
    source: "handoff_instructions",
    text: "Choose one action. submit_delivery: version=2, needsInput=false, ordered Markdown blocks with unique IDs, and a handoff with conclusions, measurements, unresolved questions and evidence. Cite your own paragraphs by blockId, authorized materials by ID and unique exact quote, and dependencies by a current registered reference. request_clarification: needsInput=true and text with the question for the root.",
  },
  {
    source: "evidence_read_instructions",
    text: "To inspect dependencies first, use action=read_evidence, needsInput=false, text, and up to four evidenceRequests. Copy each exact reference. Omit range to read the cited block. Optional ranges use absolute UTF-16 offsets, inclusive start and exclusive end, up to 2,000 units. Omit version, blocks and handoff.",
  },
];

export const goalAnswerPrompt = (goal: string, waiting: readonly unknown[], text: string) =>
  `Respond in the original root conversation. Route this answer only to the waiting subtasks it actually resolves. Return message and answers containing stepId and the resolved input. If information is still missing, ask in message and leave those steps out of answers.\nOriginal goal: ${goal}\nWaiting subtasks: ${jsonText(waiting)}\nUser: ${text}`;
