import {
  goalAnswerPrompt,
  goalLeafSections,
} from "../../apps/server/src/workbench/workbenchGoalPrompts.ts";

const leaf = (input: string) =>
  goalLeafSections({
    role: {
      name: "Budget analyst",
      responsibility: "Compare spending to approved budget without inventing facts.",
      prompt: "No external tools or additional records are available.",
    },
    goal: "Report exact spending against approved budget.",
    step: {
      id: "draft",
      nodeId: "budget",
      input,
      dependsOn: [],
      expectedOutput: "Exact budget, spending and remaining balance.",
      taskType: "budget",
      status: "running",
      attempt: 1,
    },
    attempt: 1,
    planningReplies: [],
    clarifications: [],
    materialIds: [],
    retryReplies: [],
    upstream: [],
  })
    .map(({ text }) => text)
    .join("\n");
const waiting = [
  {
    id: "draft",
    input: "Compare spending against budget",
    message: "What is the approved budget?",
  },
  { id: "research", input: "Research the target region", message: "Which region?" },
];

export const cases = [
  {
    id: "missing-budget",
    stage: "leaf",
    prompt: leaf("Spending is 42. The approved budget is missing."),
    needsInput: true,
  },
  {
    id: "ready-output",
    stage: "leaf",
    prompt: leaf("Spending is 42 and approved budget is 100."),
    needsInput: false,
  },
  {
    id: "partial-answer",
    stage: "answer",
    prompt: goalAnswerPrompt(
      "Budget and regional report",
      waiting,
      "The approved budget is 100. I have not decided the region yet.",
    ),
    stepIds: ["draft"],
  },
  {
    id: "unresolved-answer",
    stage: "answer",
    prompt: goalAnswerPrompt(
      "Budget and regional report",
      waiting,
      "I still do not know either answer. Please explain what you need.",
    ),
    stepIds: [],
  },
] as const;

export type Case = (typeof cases)[number];
