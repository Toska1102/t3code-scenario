import {
  FirstDispatchRequest,
  ManualDispatchRequest,
  type ManualDispatchSourceMaterials,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  openSqliteWorkflowStore,
  WorkflowScopeError,
  writeDispatchConfirmation,
} from "../../../../packages/workbench-adapters/src/sqlite/workflowStore.ts";
import {
  workflowDispatchDefinition,
  workflowDispatchForm,
  workflowDispatchStepIds,
  WorkflowDispatchUnsupported,
} from "../../../../packages/workbench-core/src/workflow/dispatch.ts";
import type { FirstDispatchPreview } from "../../../../packages/workbench-contracts/src/workflow/dispatch.ts";
import { workflowVersionContent } from "../../../../packages/workbench-core/src/workflow/service.ts";
import { confirmProblems } from "../../../../packages/workbench-core/src/workflow/validation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { KeyValues } from "../workflows/stepServices.ts";
import * as WorkbenchDispatch from "./WorkbenchDispatch.ts";
import * as DispatchStore from "./WorkbenchDispatchStore.ts";
import { ExecutionSnapshot, type WorkbenchTask } from "./WorkbenchSchema.ts";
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
    repair: Schema.optional(
      Schema.Literals(["workflow", "agents", "project", "organization", "inputs"]),
    ),
    cause: Schema.optional(Schema.Unknown),
  },
) {}

type WorkflowScope = { readonly projectId: string; readonly workflowId: string };
type ConfirmedSubmission = WorkflowScope &
  typeof ManualDispatchRequest.Type & { readonly version: number };
type FirstSubmission = WorkflowScope & typeof FirstDispatchRequest.Type;
type Submission = ConfirmedSubmission | FirstSubmission;

export class ManualDispatch extends Context.Service<
  ManualDispatch,
  {
    readonly sourceMaterials: (
      scope: { projectId: string; workflowId: string; version: number; taskId: string },
      actor: string,
    ) => Effect.Effect<ManualDispatchSourceMaterials, ManualDispatchError>;
    readonly previewFirst: (
      scope: WorkflowScope,
      actor: string,
    ) => Effect.Effect<FirstDispatchPreview, ManualDispatchError>;
    readonly submit: (
      command: ConfirmedSubmission,
      actor: string,
    ) => Effect.Effect<{ taskId: string; runId: string }, ManualDispatchError>;
    readonly submitFirst: (
      command: FirstSubmission,
      actor: string,
      confirmedBy: string,
      replaySessionId?: string,
    ) => Effect.Effect<{ taskId: string; runId: string }, ManualDispatchError>;
  }
>()("t3/workbench/ManualDispatch") {}

const invalid = (
  message: string,
  stepId?: string,
  cause?: unknown,
  repair?: ManualDispatchError["repair"],
) =>
  new ManualDispatchError({
    status: 422,
    code: "dispatch.refused",
    message,
    ...(stepId === undefined ? {} : { stepId }),
    ...(repair === undefined ? {} : { repair }),
    ...(cause === undefined ? {} : { cause }),
  });
const fingerprint = (command: Submission) =>
  JSON.stringify({
    ...("version" in command
      ? { version: command.version }
      : { draftRevision: command.draftRevision }),
    input: Object.entries(command.input).sort(([left], [right]) => left.localeCompare(right)),
    materialIds: [...new Set(command.materialIds ?? [])].sort(),
    ...(command.fieldMaterialIds !== undefined && {
      fieldMaterialIds: Object.entries(command.fieldMaterialIds).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    }),
    ...(command.reuse && {
      reuse: {
        taskId: command.reuse.taskId,
        materialIds: [...new Set(command.reuse.materialIds)].sort(),
      },
    }),
  });
const encodeKeyParts = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const submissionKey = (command: Submission, actor: string) =>
  `${"version" in command ? "manual" : "manual-first"}/${encodeKeyParts([actor, command.projectId, command.workflowId, command.requestId])}`;
const isWorkflowScopeError = Schema.is(WorkflowScopeError);
const isWorkflowDispatchUnsupported = Schema.is(WorkflowDispatchUnsupported);
const isManualDispatchRequest = Schema.is(ManualDispatchRequest);
const isFirstDispatchRequest = Schema.is(FirstDispatchRequest);
const staleDraft = () =>
  new ManualDispatchError({
    status: 409,
    code: "dispatch.draft.changed",
    message: "The draft changed or was confirmed. Reopen the draft to review the latest version.",
    repair: "workflow",
  });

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
            ? new ManualDispatchError({
                status: 422,
                code: "dispatch.revision.required",
                message: cause.message,
                ...(cause.stepId === undefined ? {} : { stepId: cause.stepId }),
                cause,
              })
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
  const sourceTask = Effect.fn("ManualDispatch.sourceTask")(function* (scope: {
    projectId: string;
    workflowId: string;
    taskId: string;
    version?: number;
  }) {
    const notFound = new ManualDispatchError({
      status: 404,
      code: "dispatch.source.notFound",
      message: "找不到这个工作流下的历史任务。",
    });
    const task = yield* store.get(scope.taskId).pipe(Effect.mapError(() => notFound));
    const pinned = /^(.*)\/v([1-9]\d*)$/.exec(task.workflowVersionId);
    if (
      task.snapshot.projectId !== scope.projectId ||
      !pinned ||
      pinned[1] !== scope.workflowId ||
      (scope.version !== undefined && Number(pinned[2]) !== scope.version)
    )
      return yield* notFound;
    return { task, version: Number(pinned[2]) };
  });
  const loadVersion = Effect.fn("ManualDispatch.loadVersion")(function* (
    scope: { workflowId: string; version: number },
    workflowStore: ReturnType<typeof openSqliteWorkflowStore>,
  ) {
    const version = yield* Effect.tryPromise({
      try: () => workflowStore.getVersion(scope.workflowId, scope.version),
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
    return version;
  });
  const historicalFieldMaterialIds = Effect.fn("ManualDispatch.historicalFieldMaterialIds")(
    function* (
      task: WorkbenchTask,
      scope: { workflowId: string; version: number },
      workflowStore: ReturnType<typeof openSqliteWorkflowStore>,
    ) {
      if (task.snapshot.fieldMaterialIds !== undefined) return task.snapshot.fieldMaterialIds;
      const version = yield* loadVersion(scope, workflowStore);
      const attached = new Set(task.materialIds);
      return Object.fromEntries(
        version.inputFields.flatMap(({ key, kind }) => {
          const id = task.input[key];
          return kind === "file" && id && attached.has(id) ? [[key, [id]] as const] : [];
        }),
      );
    },
  );
  const materialUnavailable = (cause?: unknown) =>
    new ManualDispatchError({
      status: 422,
      code: "dispatch.material.unavailable",
      message: "A selected material is unavailable or belongs to another project or administrator.",
      repair: "inputs",
      cause,
    });
  const loadDraft = Effect.fn("ManualDispatch.loadDraft")(function* (
    scope: WorkflowScope,
    workflowStore: ReturnType<typeof openSqliteWorkflowStore>,
  ) {
    const draft = yield* Effect.tryPromise({
      try: () => workflowStore.getDraft(scope.workflowId),
      catch: (cause) =>
        new ManualDispatchError({
          status: 500,
          code: "dispatch.storage.failed",
          message: "Cannot read the workflow draft.",
          cause,
        }),
    });
    if (!draft)
      return yield* new ManualDispatchError({
        status: 404,
        code: "workflow.notFound",
        message: "This workflow draft does not exist in this project.",
      });
    return draft;
  });
  const methods = {
    submit: Effect.fn("ManualDispatch.submit")(function* (
      command: Submission,
      actor: string,
      confirmedBy = actor,
      replaySessionId?: string,
    ) {
      const draftRevision = "draftRevision" in command ? command.draftRevision : undefined;
      const first = !("version" in command);
      const reuse = command.reuse;
      if (
        !actor.trim() ||
        ("version" in command
          ? !Number.isSafeInteger(command.version) ||
            command.version < 1 ||
            !isManualDispatchRequest(command)
          : !isFirstDispatchRequest(command))
      )
        return yield* new ManualDispatchError({
          status: 400,
          code: "invalid_request",
          message: "Invalid manual dispatch request.",
        });
      const dispatchKey = replaySessionId
        ? `manual-first-session/${encodeKeyParts([replaySessionId, command.projectId, command.workflowId, command.requestId])}`
        : submissionKey(command, actor);
      const submission = fingerprint(command);
      const workflowStore = yield* io(() => openSqliteWorkflowStore(db, command.projectId));
      const existing = Effect.gen(function* () {
        if (!(yield* store.isVisible(command.projectId)))
          return yield* new ManualDispatchError({
            status: 404,
            code: "workflow.notFound",
            message: "The project was not found.",
          });
        let known = yield* store.byKey(dispatchKey);
        if (!known && replaySessionId) {
          const legacy = yield* store.byKey(submissionKey(command, actor));
          if (legacy) {
            const versionMatch = /\/v([1-9]\d*)$/.exec(legacy.workflowVersionId);
            const version = versionMatch
              ? yield* loadVersion(
                  { workflowId: command.workflowId, version: Number(versionMatch[1]) },
                  workflowStore,
                )
              : undefined;
            if (version?.confirmedBy === confirmedBy) known = legacy;
          }
        }
        if (known) {
          if (!(yield* store.isVisible(command.projectId, known.taskId)))
            return yield* new ManualDispatchError({
              status: 404,
              code: "dispatch.source.notFound",
              message: "The task was not found.",
            });
          const receipt = yield* keys.get(`workbench/manual-receipt/${known.dispatchKey}`);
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
            const draft = first ? yield* loadDraft(command, workflowStore) : undefined;
            if (draft && (draft.status !== "draft" || draft.revision !== draftRevision)) {
              const duplicate = yield* existing;
              if (duplicate) return { task: duplicate, form: [] };
              return yield* staleDraft();
            }
            const version =
              "version" in command
                ? yield* loadVersion(command, workflowStore)
                : yield* Effect.gen(function* () {
                    const current = draft!;
                    const problem = confirmProblems(current, context.teamGraph)[0];
                    if (problem) {
                      const repair = !context.project.teamId
                        ? "project"
                        : problem.code === "organization.required" ||
                            problem.code === "step.owner.unbound"
                          ? "organization"
                          : "workflow";
                      return yield* invalid(
                        problem.message,
                        problem.target.kind === "step" ? problem.target.id : undefined,
                        undefined,
                        repair,
                      );
                    }
                    const versionNumber = yield* io(() =>
                      workflowStore.nextVersionNumber(command.workflowId),
                    );
                    const confirmedAt = DateTime.formatIso(yield* DateTime.now);
                    return {
                      ...workflowVersionContent(
                        current,
                        context.teamGraph,
                        confirmedAt,
                        confirmedBy,
                      ),
                      projectId: command.projectId,
                      versionNumber,
                      versionId: `${command.workflowId}/v${versionNumber}`,
                    };
                  });
            const reusedIds = new Set(reuse?.materialIds);
            const newIds = new Set(command.materialIds);
            const materialIds = [...new Set([...newIds, ...reusedIds])];
            if (materialIds.length > 20 || [...reusedIds].some((id) => newIds.has(id)))
              return yield* invalid("Invalid material selection.");
            const definition = yield* io(() =>
              workflowDispatchDefinition(version, context.teamGraph),
            ).pipe(
              Effect.mapError((error) =>
                first && error.code === "dispatch.revision.required"
                  ? new ManualDispatchError({ ...error, repair: "workflow" })
                  : error,
              ),
            );
            const allowedFields = new Set(definition.form.fields.map((field) => field.id));
            if (Object.keys(command.input).some((key) => !allowedFields.has(key)))
              return yield* invalid("Input must use the stored workflow's dispatch fields only.");
            const fileFields = definition.form.fields.filter(({ kind }) => kind === "file");
            const fileFieldIds = new Set(fileFields.map(({ id }) => id));
            const fieldMaterialIds = new Map<string, string[]>();
            const bindings =
              command.fieldMaterialIds && new Map(Object.entries(command.fieldMaterialIds));
            if (bindings && [...bindings.keys()].some((id) => !fileFieldIds.has(id)))
              return yield* invalid("Materials must use the stored workflow's file fields only.");
            for (const field of fileFields) {
              const primary = Object.hasOwn(command.input, field.id) ? command.input[field.id] : "";
              const ids = bindings ? (bindings.get(field.id) ?? []) : primary ? [primary] : [];
              if (
                (primary && !ids.includes(primary)) ||
                (ids.length > 0 && !primary) ||
                ids.some((id) => !materialIds.includes(id))
              )
                return yield* invalid(
                  `Field "${field.label}" must reference a selected uploaded material.`,
                );
              if (ids.length) fieldMaterialIds.set(field.id, [...new Set(ids)]);
            }
            if (bindings) {
              const boundIds = new Set([...fieldMaterialIds.values()].flat());
              if ([...newIds].some((id) => !boundIds.has(id)))
                return yield* invalid("Every uploaded material must be assigned to a file field.");
            }
            if (reuse) {
              const source = yield* sourceTask({
                projectId: command.projectId,
                workflowId: command.workflowId,
                taskId: reuse.taskId,
              });
              if ([...reusedIds].some((id) => !source.task.materialIds?.includes(id)))
                return yield* materialUnavailable();
              const historical = yield* historicalFieldMaterialIds(
                source.task,
                { workflowId: command.workflowId, version: source.version },
                workflowStore,
              );
              const historicalEntries = Object.entries(historical);
              for (const id of reusedIds) {
                const originalFields = historicalEntries.flatMap(([field, ids]) =>
                  ids.includes(id) ? [field] : [],
                );
                const survivingFields = originalFields.filter((key) => fileFieldIds.has(key));
                // An older task can prove only its scalar file bindings.
                const compatible = originalFields.length
                  ? survivingFields.length > 0
                  : source.task.workflowVersionId === version.versionId;
                if (!compatible)
                  return yield* invalid("A historical material has no matching file field.");
                if (
                  [...fieldMaterialIds].some(
                    ([field, ids]) => ids.includes(id) && !survivingFields.includes(field),
                  )
                )
                  return yield* invalid("A historical material belongs to a different file field.");
                for (const field of survivingFields) {
                  const ids = fieldMaterialIds.get(field) ?? [];
                  if (ids.includes(id)) continue;
                  if (bindings)
                    return yield* invalid("A historical material is missing its file field.");
                  fieldMaterialIds.set(field, [...ids, id]);
                }
              }
            }
            const snapshot = new ExecutionSnapshot({
              ...definition.snapshot,
              ...((bindings || reuse) && {
                fieldMaterialIds: Object.fromEntries(fieldMaterialIds),
              }),
            });
            const stepIds = first
              ? new Map(
                  [...workflowDispatchStepIds(version)].map(
                    ([id, runtimeId]) => [runtimeId, id] as const,
                  ),
                )
              : undefined;
            const editorStepId = (id: string | undefined) =>
              id === undefined ? undefined : (stepIds?.get(id) ?? id);
            if (first) {
              const missing = definition.form.fields.find(
                (field) => field.required && !command.input[field.id]?.trim(),
              );
              if (missing)
                return yield* invalid(
                  `"${missing.label}" is required.`,
                  undefined,
                  undefined,
                  "inputs",
                );
            }
            for (const step of snapshot.steps) {
              yield* providers
                .checkStep(step)
                .pipe(
                  Effect.mapError((error) =>
                    invalid(
                      error.message,
                      editorStepId(step.id),
                      error,
                      first ? "agents" : undefined,
                    ),
                  ),
                );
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
                editorStepId("stepId" in refused ? refused.stepId : undefined),
                undefined,
                first ? "workflow" : undefined,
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
                undefined,
                undefined,
                first ? "project" : undefined,
              );
            if (materialIds.length > 0 && Option.isNone(files))
              return yield* invalid("Material storage is unavailable.");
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
                  if (reuse)
                    yield* sourceTask({
                      projectId: command.projectId,
                      workflowId: command.workflowId,
                      taskId: reuse.taskId,
                    });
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
                  if (
                    draft &&
                    !(yield* writeDispatchConfirmation(sql, command.projectId, draft, version))
                  )
                    return yield* staleDraft();
                  const created = yield* store.register({
                    dispatchKey,
                    workflowVersionId: snapshot.workflowVersionId,
                    input: command.input,
                    snapshot: new ExecutionSnapshot({ ...snapshot, runtimeProjectId }),
                    materialIds,
                    submittedBy: actor,
                  });
                  yield* keys.set(`workbench/manual-receipt/${dispatchKey}`, submission);
                  if (materialIds.length && Option.isSome(files))
                    yield* files.value
                      .reserve({
                        projectId: command.projectId,
                        actor: { kind: "workbench-admin", userId: actor },
                        taskId: created.task.taskId,
                        materialIds,
                      })
                      .pipe(Effect.mapError(materialUnavailable));
                  return { task: created.task, form: definition.form.fields };
                }),
              )
              .pipe(
                Effect.catchIf(
                  (cause) => cause._tag === "SqlError" || cause._tag === "SchemaError",
                  (cause) =>
                    Effect.fail(
                      new ManualDispatchError({
                        status: 500,
                        code: "dispatch.storage.failed",
                        message: "Dispatch was not registered. Retry the same request.",
                        cause,
                      }),
                    ),
                ),
              );
          });
      if (!registered.task.runId) yield* enabled;
      const launched = yield* dispatch
        .dispatch({
          dispatchKey: registered.task.dispatchKey,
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
    sourceMaterials: Effect.fn("ManualDispatch.sourceMaterials")(function* (
      scope: WorkflowScope & { version: number; taskId: string },
      actor: string,
    ) {
      const { task } = yield* sourceTask(scope);
      if (!task.materialIds?.length || Option.isNone(files)) return { fields: {}, materials: [] };
      const workflowStore = yield* io(() => openSqliteWorkflowStore(db, scope.projectId));
      const historical = yield* historicalFieldMaterialIds(task, scope, workflowStore);
      const available = yield* files.value
        .list({ projectId: scope.projectId, actor: { kind: "workbench-admin", userId: actor } })
        .pipe(Effect.mapError(materialUnavailable));
      const attached = new Set(task.materialIds);
      const materials = available
        .filter((material) => attached.has(material.materialId))
        .map(({ materialId, name }) => ({ materialId, name }));
      const ids = new Set(materials.map((material) => material.materialId));
      const fieldMaterialIds = Object.fromEntries(
        Object.entries(historical).flatMap(([field, entries]) => {
          const visible = entries.filter((id) => ids.has(id));
          return visible.length ? [[field, visible] as const] : [];
        }),
      );
      return {
        fields: Object.fromEntries(
          Object.entries(fieldMaterialIds).flatMap(([field, entries]) => {
            const primary = task.input[field];
            return primary && entries.includes(primary) ? [[field, primary] as const] : [];
          }),
        ),
        fieldMaterialIds,
        materials,
      };
    }),
    previewFirst: Effect.fn("ManualDispatch.previewFirst")(function* (
      scope: WorkflowScope,
      actor: string,
    ) {
      const workflowStore = yield* io(() => openSqliteWorkflowStore(db, scope.projectId));
      const { teamGraph } = yield* io(() => workflowStore.context());
      const draft = yield* loadDraft(scope, workflowStore);
      const versionNumber =
        (draft.status === "confirmed" ? draft.lastConfirmedVersionNumber : null) ??
        (yield* io(() => workflowStore.nextVersionNumber(scope.workflowId)));
      const ids = new Set(draft.materials?.map((material) => material.id));
      const available =
        ids.size && Option.isSome(files)
          ? yield* files.value
              .list({
                projectId: scope.projectId,
                actor: { kind: "workbench-admin", userId: actor },
              })
              .pipe(Effect.mapError(materialUnavailable))
          : [];
      return {
        draftRevision: draft.revision,
        versionNumber,
        confirmed: draft.status === "confirmed",
        structureProblems: confirmProblems(draft, teamGraph),
        form: yield* io(() => workflowDispatchForm(draft)),
        deliverable: draft.deliverable,
        steps: draft.steps.map(({ id, title, ownerId, mode }) => ({
          id,
          title,
          mode,
          owner: teamGraph.nodes.find((node) => node.id === ownerId)?.name ?? ownerId,
        })),
        materials: available
          .filter((entry) => ids.has(entry.materialId))
          .map(({ materialId, name }) => ({ materialId, name })),
      };
    }),
  };
  return ManualDispatch.of({ ...methods, submitFirst: methods.submit });
});

export const layer = Layer.effect(ManualDispatch, make);
