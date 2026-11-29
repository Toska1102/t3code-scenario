import { ManualDispatchRequest } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  openSqliteWorkflowStore,
  WorkflowScopeError,
} from "../../../../packages/workbench-adapters/src/sqlite/workflowStore.ts";
import {
  workflowDispatchDefinition,
  WorkflowDispatchUnsupported,
} from "../../../../packages/workbench-core/src/workflow/dispatch.ts";
import * as ServerSettings from "../serverSettings.ts";
import { KeyValues } from "../workflows/stepServices.ts";
import * as WorkbenchDispatch from "./WorkbenchDispatch.ts";
import * as DispatchStore from "./WorkbenchDispatchStore.ts";
import { ExecutionSnapshot } from "./WorkbenchSchema.ts";
import { WorkflowDatabase } from "./WorkbenchWorkflows.ts";
import * as Files from "./files/WorkbenchFiles.ts";
import * as ProviderAvailability from "./workbenchProviderAvailability.ts";
import { GoalProject } from "./goalProjectLocation.ts";

export class ManualDispatchError extends Schema.TaggedError<ManualDispatchError>()(
  "ManualDispatchError",
  {
    status: Schema.Literals([400, 404, 409, 422, 500, 503]),
    code: Schema.String,
    message: Schema.String,
    taskId: Schema.optional(Schema.String),
    stepId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Unknown),
  },
) {}

type Submission = typeof ManualDispatchRequest.Type & {
  readonly projectId: string;
  readonly workflowId: string;
  readonly version: number;
};

export class ManualDispatch extends Context.Service<
  ManualDispatch,
  {
    readonly submit: (
      command: Submission,
      actor: string,
    ) => Effect.Effect<{ taskId: string; runId: string }, ManualDispatchError>;
  }
>()("t3/workbench/ManualDispatch") {}

const isWorkflowScopeError = Schema.is(WorkflowScopeError);
const isWorkflowDispatchUnsupported = Schema.is(WorkflowDispatchUnsupported);
const isManualDispatchRequest = Schema.is(ManualDispatchRequest);

const invalid = (message: string, stepId?: string, cause?: unknown) =>
  new ManualDispatchError({
    status: 422,
    code: "dispatch.refused",
    message,
    ...(stepId === undefined ? {} : { stepId }),
    ...(cause === undefined ? {} : { cause }),
  });
const fingerprint = (command: Submission) =>
  JSON.stringify({
    version: command.version,
    input: Object.entries(command.input).sort(([left], [right]) => left.localeCompare(right)),
    materialIds: [...new Set(command.materialIds ?? [])].sort(),
  });
const submissionKey = (command: Submission, actor: string) =>
  `manual/${JSON.stringify([actor, command.projectId, command.workflowId, command.requestId])}`;
const isWorkflowScopeError = Schema.is(WorkflowScopeError);
const isWorkflowDispatchUnsupported = Schema.is(WorkflowDispatchUnsupported);
const isManualDispatchRequest = Schema.is(ManualDispatchRequest);

const make = Effect.gen(function* () {
  const { db } = yield* WorkflowDatabase;
  const sql = yield* SqlClient.SqlClient;
  const keys = yield* KeyValues;
  const store = yield* DispatchStore.WorkbenchDispatchStore;
  const dispatch = yield* WorkbenchDispatch.WorkbenchDispatch;
  const providers = yield* ProviderAvailability.make;
  const settings = yield* ServerSettings.ServerSettingsService;
  const files = yield* Effect.serviceOption(Files.WorkbenchFiles);
  const fs = yield* FileSystem.FileSystem;
  const projects = yield* GoalProject;
  const io = <Value>(read: () => Value) =>
    Effect.try({
      try: read,
      catch: (cause) =>
        isWorkflowScopeError(cause)
          ? new ManualDispatchError({
              status: 404,
              code: "workflow.notFound",
              message: cause.message,
              cause,
            })
          : isWorkflowDispatchUnsupported(cause)
            ? invalid(cause.message, cause.stepId, cause)
            : new ManualDispatchError({
                status: 500,
                code: "dispatch.storage.failed",
                message: "Cannot read the stored workflow. Retry the same request.",
                cause,
              }),
    });
  const enabled = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new ManualDispatchError({
            status: 503,
            code: "dispatch.unavailable",
            message: "Cannot read workflow settings.",
            cause,
          }),
      ),
    );
    if (!current.workflowsEnabled)
      return yield* new ManualDispatchError({
        status: 503,
        code: "workflows.disabled",
        message: "Workflows are disabled. Enable workflows before dispatching.",
      });
  });
  return ManualDispatch.of({
    submit: Effect.fn("ManualDispatch.submit")(function* (command, actor) {
      if (
        !actor.trim() ||
        !Number.isSafeInteger(command.version) ||
        command.version < 1 ||
        !isManualDispatchRequest(command)
      )
        return yield* new ManualDispatchError({
          status: 400,
          code: "invalid_request",
          message: "Invalid manual dispatch request.",
        });
      const dispatchKey = submissionKey(command, actor);
      const receiptKey = `workbench/manual-receipt/${dispatchKey}`;
      const submission = fingerprint(command);
      const workflowStore = yield* io(() => openSqliteWorkflowStore(db, command.projectId));
      const existing = Effect.gen(function* () {
        const receipt = yield* keys.get(receiptKey);
        const known = yield* store.byKey(dispatchKey);
        if (known) {
          if (receipt !== submission)
            return yield* new ManualDispatchError({
              status: 409,
              code: "dispatch.request.conflict",
              message: "This requestId already belongs to different input or a different version.",
              taskId: known.taskId,
            });
          return known;
        }
        return undefined;
      });
      const known = yield* existing;
      const registered = known
        ? { task: known, form: [] }
        : yield* Effect.gen(function* () {
            yield* enabled;
            const context = yield* io(() => workflowStore.context());
            const version = yield* Effect.tryPromise({
              try: () => workflowStore.getVersion(command.workflowId, command.version),
              catch: (cause) =>
                new ManualDispatchError({
                  status: 500,
                  code: "dispatch.storage.failed",
                  message: "Cannot read the stored workflow version.",
                  cause,
                }),
            });
            if (!version)
              return yield* new ManualDispatchError({
                status: 404,
                code: "workflow.notFound",
                message: "This confirmed workflow version does not exist in this project.",
              });
            const definition = yield* io(() =>
              workflowDispatchDefinition(version, context.teamGraph),
            );
            const snapshot = new ExecutionSnapshot(definition.snapshot);
            const allowedFields = new Set(definition.form.fields.map((field) => field.id));
            if (Object.keys(command.input).some((key) => !allowedFields.has(key)))
              return yield* invalid("Input must use the stored workflow's dispatch fields only.");
            for (const field of definition.form.fields) {
              if (
                field.kind === "file" &&
                command.input[field.id] &&
                !command.materialIds?.includes(command.input[field.id]!)
              )
                return yield* invalid(
                  `Field "${field.label}" must reference a selected uploaded material.`,
                );
            }
            for (const step of snapshot.steps) {
              yield* providers
                .checkStep(step)
                .pipe(Effect.mapError((error) => invalid(error.message, step.id, error)));
            }
            const refused = WorkbenchDispatch.checkDispatch({
              form: definition.form.fields,
              input: command.input,
              snapshot,
              capabilities: { enforces: () => false, instanceAvailable: () => true },
            });
            if (refused)
              return yield* invalid(
                refused.message,
                "stepId" in refused ? refused.stepId : undefined,
              );
            if (
              context.project.workDirectory !== null &&
              !(yield* fs.stat(context.project.workDirectory).pipe(
                Effect.map((stat) => stat.type === "Directory"),
                Effect.orElseSucceed(() => false),
              ))
            )
              return yield* invalid(
                "The project needs an existing work directory before dispatching.",
              );
            if ((command.materialIds?.length ?? 0) > 0 && Option.isNone(files))
              return yield* invalid("Material storage is unavailable.");
            if (Option.isSome(files))
              for (const materialId of new Set(command.materialIds ?? [])) {
                yield* files.value
                  .read({
                    projectId: command.projectId,
                    actor: { kind: "workbench-admin", userId: actor },
                    materialId,
                  })
                  .pipe(
                    Effect.mapError((cause) =>
                      invalid(
                        "A selected material is unavailable or belongs to another project or administrator.",
                        undefined,
                        cause,
                      ),
                    ),
                  );
              }
            const runtimeProjectId = yield* projects
              .resolve(command.projectId, context.project.workDirectory, context.project.name)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ManualDispatchError({
                      status: 503,
                      code: "dispatch.workspace.unavailable",
                      message:
                        "Cannot prepare the project's execution workspace. Retry the same request.",
                      cause,
                    }),
                ),
              );
            return yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const duplicate = yield* existing;
                  if (duplicate) return { task: duplicate, form: [] };
                  const current = yield* io(() => workflowStore.context());
                  if (
                    current.project.teamId !== context.project.teamId ||
                    current.teamGraph.revision !== context.teamGraph.revision ||
                    current.project.workDirectory !== context.project.workDirectory
                  )
                    return yield* new ManualDispatchError({
                      status: 409,
                      code: "dispatch.context.changed",
                      message:
                        "The organization or project changed during validation. Retry the same request.",
                    });
                  const created = yield* store.register({
                    dispatchKey,
                    workflowVersionId: snapshot.workflowVersionId,
                    input: command.input,
                    snapshot: new ExecutionSnapshot({ ...snapshot, runtimeProjectId }),
                    materialIds: [...new Set(command.materialIds ?? [])],
                    submittedBy: actor,
                  });
                  yield* keys.set(receiptKey, submission);
                  return { task: created.task, form: definition.form.fields };
                }),
              )
              .pipe(
                Effect.catchTags({
                  SqlError: (cause) =>
                    Effect.fail(
                      new ManualDispatchError({
                        status: 500,
                        code: "dispatch.storage.failed",
                        message: "Dispatch was not registered. Retry the same request.",
                        cause,
                      }),
                    ),
                }),
              );
          });
      if (!registered.task.runId) yield* enabled;
      const launched = yield* dispatch
        .dispatch({
          dispatchKey,
          form: registered.form,
          input: registered.task.input,
          snapshot: registered.task.snapshot,
          materialIds: registered.task.materialIds ?? [],
          submittedBy: actor,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ManualDispatchError({
                status: 503,
                code: "dispatch.start.pending",
                message:
                  "The task is saved but could not start. Retry this request to recover the same task.",
                taskId: registered.task.taskId,
                cause,
              }),
          ),
        );
      if (!launched.runId)
        return yield* new ManualDispatchError({
          status: 503,
          code: "dispatch.start.pending",
          message: "The task is waiting to start. Retry the same request.",
          taskId: registered.task.taskId,
        });
      return { taskId: registered.task.taskId, runId: launched.runId };
    }),
  });
});

export const layer = Layer.effect(ManualDispatch, make);
