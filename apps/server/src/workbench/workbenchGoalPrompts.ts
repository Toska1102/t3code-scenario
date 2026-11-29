import type { WorkbenchGoalSnapshot } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const goalLeafPrompt = (input: {
  role: { name: string; responsibility: string; prompt: string };
  goal: string;
  step: WorkbenchGoalSnapshot["steps"][number];
  attempt: number;
  upstream: readonly { id: string; output?: string | undefined }[];
  rework?: unknown;
}) =>
  `Role: ${input.role.name}\nResponsibility: ${input.role.responsibility}\nInstructions: ${input.role.prompt}\nOriginal goal: ${input.goal}\nSubtask: ${input.step.id}\nAttempt: ${input.attempt}\nInput: ${input.step.input}\nClarifications: ${jsonText(input.step.clarifications ?? [])}\nUpstream outputs: ${jsonText(input.upstream)}\nExpected output: ${input.step.expectedOutput}${input.rework ? `\nReview return and rejected output to correct: ${jsonText(input.rework)}` : ""}\nReturn needsInput=false and text containing the deliverable. If essential information is missing, return needsInput=true and text containing a specific question for the root to ask the user; never present a question as a completed deliverable.`;

export const goalAnswerPrompt = (goal: string, waiting: readonly unknown[], text: string) =>
  `Respond in the original root conversation. Route this answer only to the waiting subtasks it actually resolves. Return message and answers containing stepId and the resolved input. If information is still missing, ask in message and leave those steps out of answers.\nOriginal goal: ${goal}\nWaiting subtasks: ${jsonText(waiting)}\nUser: ${text}`;
