import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { WorkbenchGoalAdjustmentScope } from "./workbenchGoals.ts";

export const ROLE_MEMORY_ORIGIN = "t3-workbench/role-chat";

const chatTask = Schema.Struct({
  taskId: Schema.NonEmptyString,
  taskKind: Schema.optional(Schema.Literal("manual")),
});
const input = {
  requestId: Schema.NonEmptyString.check(Schema.isMaxLength(200)),
  roleId: Schema.NonEmptyString,
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(100_000)),
};
export const SubmitWorkbenchRoleChat = Schema.Union([
  Schema.Struct({ ...input, kind: Schema.Literal("question"), task: Schema.optional(chatTask) }),
  Schema.Struct({ ...input, kind: Schema.Literal("feedback"), task: chatTask }),
]);
export type SubmitWorkbenchRoleChat = typeof SubmitWorkbenchRoleChat.Type;

export const WorkbenchRoleChatRoles = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
  }),
);
export const WorkbenchRoleChatReceipt = Schema.Struct({ messageId: Schema.String });

const message = {
  id: Schema.String,
  projectId: Schema.String,
  createdAt: Schema.String,
  actorId: Schema.String,
  taskKind: Schema.optional(Schema.Literal("manual")),
  text: Schema.String,
  step: Schema.optional(Schema.Struct({ id: Schema.String, attempt: Schema.Number })),
};
const roleMessage = {
  ...message,
  taskId: Schema.optional(Schema.String),
  roleId: Schema.String,
  roleName: Schema.String,
};

export const WorkbenchProjectChat = Schema.Struct({
  version: Schema.Literal(1),
  before: Schema.optional(Schema.Number),
  after: Schema.optional(Schema.Number),
  messages: Schema.Array(
    Schema.Union([
      Schema.Struct({
        ...message,
        taskId: Schema.String,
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
      }),
      Schema.Struct({ ...roleMessage, kind: Schema.Literals(["role_question", "role_feedback"]) }),
      Schema.Struct({
        ...roleMessage,
        kind: Schema.Literals(["role_reply", "role_failed"]),
        questionId: Schema.String,
      }),
    ]),
  ),
});
export type WorkbenchProjectChat = typeof WorkbenchProjectChat.Type;
