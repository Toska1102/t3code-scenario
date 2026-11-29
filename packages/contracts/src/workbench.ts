// The agent-team workbench wire contracts: what a dispatch carries, what the trusted executor
// reads, what the task record keeps, and the HTTP surface the web and mobile clients use.
// Business workflow versions and the T3 executor version are both pinned on the record; nothing
// here may default to "latest".
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";

import * as HttpServerRespondable from "effect/http/HttpServerRespondable";

import {
  EnvironmentAuthInvalidError,
  EnvironmentAuthenticatedAuth,
  EnvironmentInternalError,
  EnvironmentScopeRequiredError,
  OptionalBearerHeaders,
} from "./environmentHttp.ts";

/** The exact trusted T3 executor this workbench runs every task with. */
export const WORKBENCH_EXECUTOR_NAME = "t3-workbench/task-executor";
export const WORKBENCH_EXECUTOR_VERSION = 1;

/** One field of a dispatch form, as the workflow author defined it. */
export class DispatchFormField extends Schema.Class<DispatchFormField>("DispatchFormField")({
  /** Stable identifier; also the placeholder name a step brief may interpolate. */
  id: Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]*$/)),
  label: Schema.String,
  kind: Schema.Literals(["shortText", "longText", "file"]),
  required: Schema.optional(Schema.Boolean),
  help: Schema.optional(Schema.String),
}) {}

export class DispatchFormDefinition extends Schema.Class<DispatchFormDefinition>(
  "DispatchFormDefinition",
)({
  title: Schema.String,
  description: Schema.optional(Schema.String),
  fields: Schema.Array(DispatchFormField),
}) {}

/** What the person dispatching filled in, by field id. File fields carry uploaded material ids. */
export const DispatchInput = Schema.Record(Schema.String, Schema.String);
export type DispatchInput = typeof DispatchInput.Type;

export const ManualDispatchRequest = Schema.Struct({
  requestId: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(200),
    Schema.isPattern(/\S/),
  ),
  input: DispatchInput,
  materialIds: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMaxLength(20)),
  ),
});

/** A hard limit the workflow asks the executor to guarantee, and the executor reports on. */
export class HardLimit extends Schema.Class<HardLimit>("HardLimit")({
  /** What kind of enforcement the step needs, such as "token" or "tool". */
  kind: Schema.String,
  value: Schema.String,
  /** The snapshot step that needs it, so a refusal names where to fix. */
  stepId: Schema.String,
}) {}

/** One step of the trusted snapshot: an agent job with its upstream dependencies. */
export class SnapshotStep extends Schema.Class<SnapshotStep>("SnapshotStep")({
  id: Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]*$/)),
  name: Schema.String,
  /** The agent instance to run this step on, as the snapshot pins it. */
  agentInstanceId: Schema.String,
  model: Schema.String,
  /** Step brief; `{fieldId}` placeholders are filled from the dispatch input. */
  brief: Schema.String,
  dependsOn: Schema.optional(Schema.Array(Schema.String)),
}) {}

/** The human review gate one step's output passes before the task may complete. */
export class SnapshotReview extends Schema.Class<SnapshotReview>("SnapshotReview")({
  title: Schema.String,
  /** The step whose output the review looks at. */
  stepId: Schema.String,
  reviewerId: Schema.optional(Schema.String),
  ownerNodeId: Schema.optional(Schema.String),
}) {}

/**
 * The structured snapshot a confirmed business workflow version hands the executor. It is data,
 * validated here; the executor never reads the business workflow's code.
 */
export class ExecutionSnapshot extends Schema.Class<ExecutionSnapshot>("ExecutionSnapshot")({
  /** The business workflow version this task runs under, exact and never "latest". */
  workflowVersionId: Schema.String,
  teamId: Schema.String,
  projectId: Schema.String,
  organizationRevision: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
  ),
  runtimeProjectId: Schema.optional(Schema.String),
  steps: Schema.Array(SnapshotStep),
  review: Schema.optional(SnapshotReview),
  hardLimits: Schema.optional(Schema.Array(HardLimit)),
}) {}

/** One workbench task: the record a dispatch creates and the runtime drives to completion. */
export class WorkbenchTask extends Schema.Class<WorkbenchTask>("WorkbenchTask")({
  taskId: Schema.String,
  /** The stable key a retry of this dispatch comes back with; one key is one task. */
  dispatchKey: Schema.String,
  projectId: Schema.String,
  teamId: Schema.String,
  /** The business workflow version pinned at dispatch time. */
  workflowVersionId: Schema.String,
  /** The executor and its exact version pinned at dispatch time. */
  executorName: Schema.String,
  executorVersion: Schema.Number,
  input: DispatchInput,
  snapshot: ExecutionSnapshot,
  materialIds: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(20))),
  submittedBy: Schema.optional(Schema.String),
  status: Schema.Literals(["registered", "launched", "completed", "failed"]),
  /** The T3 run once the outbox launched it; a registered task has none yet. */
  runId: Schema.optional(Schema.String),
  /** Why a `failed` task failed. */
  failureReason: Schema.optional(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
}) {}

/** The formal result, saved only after the run succeeded, under an id fixed per task. */
export class FormalResult extends Schema.Class<FormalResult>("FormalResult")({
  /** Fixed per task, so a retry of the same save writes the same result. */
  resultId: Schema.String,
  taskId: Schema.String,
  summary: Schema.String,
  text: Schema.String,
  savedAt: Schema.String,
}) {}

/** The launch intent waiting in the outbox: committed business state, external start pending. */
export class LaunchIntent extends Schema.Class<LaunchIntent>("LaunchIntent")({
  dispatchKey: Schema.String,
  taskId: Schema.String,
  executorName: Schema.String,
  executorVersion: Schema.Number,
  input: DispatchInput,
  snapshot: ExecutionSnapshot,
  materialIds: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(20))),
  submittedBy: Schema.optional(Schema.String),
}) {}

/** How a finished run settles its task, as the executor's own outcome states it. */
export const ExecutorFileReference = Schema.Struct({
  materialId: Schema.String.check(Schema.isPattern(/^wbmat-[0-9a-f-]{36}$/)),
  name: Schema.optional(Schema.String),
});

export class ExecutorOutcome extends Schema.Class<ExecutorOutcome>("ExecutorOutcome")({
  summary: Schema.String,
  text: Schema.String,
  files: Schema.optional(Schema.Array(ExecutorFileReference).check(Schema.isMaxLength(20))),
}) {}

/** Why a dispatch was refused: "team", "input", "limit", or "structure". */
export class WorkbenchDispatchRefusedError extends Schema.TaggedError<WorkbenchDispatchRefusedError>()(
  "WorkbenchDispatchRefusedError",
  {
    reason: Schema.Literals(["team", "input", "limit", "structure"]),
    problem: Schema.String,
    /** The snapshot step a limit or structure refusal is about, when there is one. */
    stepId: Schema.optional(Schema.String),
  },
  { httpApiStatus: 422 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(WorkbenchDispatchRefusedError)(this, { status: 422 });
  }

  override get message(): string {
    return this.problem;
  }
}

export class WorkbenchTaskNotFoundError extends Schema.TaggedError<WorkbenchTaskNotFoundError>()(
  "WorkbenchTaskNotFoundError",
  {
    taskId: Schema.String,
  },
  { httpApiStatus: 404 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(WorkbenchTaskNotFoundError)(this, { status: 404 });
  }

  override get message(): string {
    return `Workbench task ${this.taskId} was not found.`;
  }
}

/** The dispatch a client submits: the form's definition, the filled values, the pinned snapshot. */
export class WorkbenchDispatchCommand extends Schema.Class<WorkbenchDispatchCommand>(
  "WorkbenchDispatchCommand",
)({
  dispatchKey: Schema.String,
  form: Schema.Array(DispatchFormField),
  input: DispatchInput,
  snapshot: ExecutionSnapshot,
  materialIds: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(20))),
}) {}

/** What a dispatch (or a retry of one) resolves to: the task, and the run once launched. */
export class WorkbenchDispatchReceipt extends Schema.Class<WorkbenchDispatchReceipt>(
  "WorkbenchDispatchReceipt",
)({
  task: WorkbenchTask,
  created: Schema.Boolean,
  runId: Schema.optional(Schema.String),
}) {}

const WORKBENCH_HTTP_ERRORS = [
  EnvironmentAuthInvalidError,
  EnvironmentScopeRequiredError,
  EnvironmentInternalError,
];

/** The workbench HTTP surface: dispatch, resolve a dispatch by key, read a task and its result. */
export class EnvironmentWorkbenchHttpApi extends HttpApiGroup.make("workbench")
  .add(
    HttpApiEndpoint.post("dispatch", "/api/workbench/dispatch", {
      headers: OptionalBearerHeaders,
      payload: WorkbenchDispatchCommand,
      success: WorkbenchDispatchReceipt,
      error: [WorkbenchDispatchRefusedError, ...WORKBENCH_HTTP_ERRORS],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.get("taskByKey", "/api/workbench/by-key/{dispatchKey}", {
      headers: OptionalBearerHeaders,
      params: Schema.Struct({ dispatchKey: Schema.String }),
      success: WorkbenchDispatchReceipt,
      error: [WorkbenchTaskNotFoundError, ...WORKBENCH_HTTP_ERRORS],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.get("task", "/api/workbench/tasks/{taskId}", {
      headers: OptionalBearerHeaders,
      params: Schema.Struct({ taskId: Schema.String }),
      success: WorkbenchTask,
      error: [WorkbenchTaskNotFoundError, ...WORKBENCH_HTTP_ERRORS],
    }).middleware(EnvironmentAuthenticatedAuth),
  )
  .add(
    HttpApiEndpoint.get("taskResult", "/api/workbench/tasks/{taskId}/result", {
      headers: OptionalBearerHeaders,
      params: Schema.Struct({ taskId: Schema.String }),
      /** No formal result yet is a normal state for a registered or launched task, not an error. */
      success: Schema.NullOr(FormalResult),
      error: [WorkbenchTaskNotFoundError, ...WORKBENCH_HTTP_ERRORS],
    }).middleware(EnvironmentAuthenticatedAuth),
  ) {}
