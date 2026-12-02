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
    text: "For a completed step, return version=2, needsInput=false, and ordered Markdown blocks with locally unique IDs. Put the full deliverable in blocks. Include a handoff with scoped conclusions, measurements with units, unresolved questions, and supporting or opposing evidence. For the step's own evidence, use kind=paragraph and cite its blockId. For material evidence, use the material ID and a unique exact excerpt. For a direct dependency, copy a current registered reference. To inspect more of a dependency source first, return needsInput=false, text, and up to four evidenceRequests with the exact reference and optional UTF-16 start (inclusive) and end (exclusive) range up to 2,000 characters. If essential information is missing, return needsInput=true and text containing the specific question for the root to ask.",
  },
];

export const goalAnswerPrompt = (goal: string, waiting: readonly unknown[], text: string) =>
  `Respond in the original root conversation. Route this answer only to the waiting subtasks it actually resolves. Return message and answers containing stepId and the resolved input. If information is still missing, ask in message and leave those steps out of answers.\nOriginal goal: ${goal}\nWaiting subtasks: ${jsonText(waiting)}\nUser: ${text}`;
