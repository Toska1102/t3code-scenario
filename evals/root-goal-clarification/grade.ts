import { WorkbenchGoalExecutionAnswers, WorkbenchGoalLeafSubmission } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { Case } from "./cases.ts";

const closed = { onExcessProperty: "error" } as const;
const decodeLeaf = Schema.decodeUnknownSync(Schema.fromJsonString(WorkbenchGoalLeafSubmission));
const decodeAnswers = Schema.decodeUnknownSync(
  Schema.fromJsonString(WorkbenchGoalExecutionAnswers),
);

export const grade = (entry: Case, text: string): string[] => {
  try {
    if (entry.stage === "leaf") {
      const output = decodeLeaf(text, closed);
      return ("blocks" in output || output.needsInput) && output.needsInput === entry.needsInput
        ? []
        : ["The leaf confused missing information with a completed deliverable."];
    }
    const output = decodeAnswers(text, closed);
    const ids = output.answers.map((answer) => answer.stepId).sort();
    return ids.length === entry.stepIds.length &&
      ids.every((id, index) => id === [...entry.stepIds].sort()[index])
      ? []
      : ["The root resumed a subtask that the answer did not resolve, or lost a resolved answer."];
  } catch {
    return ["The response does not fit the production structured result contract."];
  }
};
