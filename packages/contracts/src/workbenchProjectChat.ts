import * as Schema from "effect/Schema";

export const WorkbenchProjectChat = Schema.Struct({
  version: Schema.Literal(1),
  messages: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      projectId: Schema.String,
      taskId: Schema.String,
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
      ]),
      text: Schema.String,
      step: Schema.optional(Schema.Struct({ id: Schema.String, attempt: Schema.Number })),
    }),
  ),
});
export type WorkbenchProjectChat = typeof WorkbenchProjectChat.Type;
