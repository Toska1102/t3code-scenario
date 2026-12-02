import * as Schema from "effect/Schema";
import { WorkbenchGoalAdjustmentScope } from "./workbenchGoals.ts";

export const WorkbenchProjectChat = Schema.Struct({
  version: Schema.Literal(1),
  before: Schema.optional(Schema.Number),
  after: Schema.optional(Schema.Number),
  messages: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      projectId: Schema.String,
      taskId: Schema.String,
      taskKind: Schema.optional(Schema.Literal("manual")),
      createdAt: Schema.String,
      actorId: Schema.String,
      actorName: Schema.optional(Schema.String),
      kind: Schema.Literals([
        "user",
        "root_reply",
        "workbench",
        "clarification",
        "blocked",
        "review",
        "delivery",
        "adjustment_request",
        "adjustment_confirmed",
        "adjustment_clarification",
        "adjustment_failed",
      ]),
      adjustment: Schema.optional(WorkbenchGoalAdjustmentScope),
      resultId: Schema.optional(Schema.String),
      text: Schema.String,
      step: Schema.optional(Schema.Struct({ id: Schema.String, attempt: Schema.Number })),
    }),
  ),
});
export type WorkbenchProjectChat = typeof WorkbenchProjectChat.Type;
