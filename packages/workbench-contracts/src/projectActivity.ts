import * as Schema from "effect/Schema";

export const WorkflowLink = Schema.Struct({
  id: Schema.String,
  version: Schema.String,
  name: Schema.String,
});

export const ProjectActivityTask = Schema.Struct({
  kind: Schema.Literals(["goal", "manual"]),
  id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  statusLabel: Schema.String,
  hasOpenReview: Schema.Boolean,
  pendingReviews: Schema.Array(Schema.Struct({ stepId: Schema.String, attempt: Schema.Number })),
  // Clarifications waiting on the user, with the exact waiting step attempt.
  clarifications: Schema.Array(
    Schema.Struct({ stepId: Schema.String, attempt: Schema.Number }),
  ),
  // A blocker the team can retry itself; never mixed into user todos.
  teamBlocked: Schema.Boolean,
  workflow: Schema.NullOr(WorkflowLink),
  plan: Schema.NullOr(Schema.Struct({ stepCount: Schema.Number })),
});
export type ProjectActivityTask = typeof ProjectActivityTask.Type;

export const ProjectActivityWorkflow = Schema.Struct({
  ...WorkflowLink.fields,
  description: Schema.String,
  state: Schema.Literals(["draft", "confirmed"]),
});
export type ProjectActivityWorkflow = typeof ProjectActivityWorkflow.Type;

export const ProjectActivity = Schema.Struct({
  tasks: Schema.Array(ProjectActivityTask),
  workflows: Schema.Array(ProjectActivityWorkflow),
});
export type ProjectActivity = typeof ProjectActivity.Type;
