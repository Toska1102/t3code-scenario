import { layersOf } from "../../../../packages/workbench-core/src/tasks/domain/ExecutionLayers.ts";
// The workbench dispatch service: validate a dispatch against the current gates, register it as
// one business transaction, and only after that transaction commits start the trusted executor.
// A stable dispatch key makes the external start idempotent, so a lost response, a crash or a
// server restart takes the same dispatch back to the same task and the same run.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import type { WorkflowRunStatus } from "@t3tools/contracts";

import * as Workflows from "../workflows/Workflows.ts";

import { WorkbenchDispatchStore, type RunSettlement } from "./WorkbenchDispatchStore.ts";
import {
  type DispatchFormField,
  DispatchInput,
  DispatchRefused,
  type ExecutionSnapshot,
  ExecutorOutcome,
  type HardLimit,
  WorkbenchTask,
  WorkbenchTaskNotFound,
} from "./WorkbenchSchema.ts";
import { ExecutorPayload } from "../workflows/workbenchExecutor.ts";
import * as WorkbenchFiles from "./files/WorkbenchFiles.ts";
import { isSqliteContention } from "./workbenchSqlite.ts";

// The run's result is already a JSON object; this is the executor outcome shape inside it.
const decodeOutcome = Schema.decodeUnknownOption(ExecutorOutcome);

/**
 * What the host says the executor can guarantee of an agent instance. Unknown means the adapter
 * could not prove enforcement, and a dispatch that needs it is refused before anything starts.
 */
export class WorkbenchCapabilities extends Context.Service<
  WorkbenchCapabilities,
  {
    /** Can this host enforce `limit` on the step that asks for it, today? */
    readonly enforces: (limit: HardLimit) => boolean;
    /** Is the agent instance a step is pinned to available to run on, today? */
    readonly instanceAvailable: (agentInstanceId: string) => boolean;
  }
>()("t3/workbench/WorkbenchDispatch/WorkbenchCapabilities") {}

/** The safe default: nothing is proven enforceable, so a dispatch that needs a limit refuses. */
export const layerCapabilitiesUnknown = Layer.succeed(
  WorkbenchCapabilities,
  WorkbenchCapabilities.of({
    enforces: () => false,
    instanceAvailable: () => false,
  }),
);

export class WorkbenchDispatchError extends Schema.TaggedError<WorkbenchDispatchError>()(
  "WorkbenchDispatchError",
  { problem: Schema.String },
) {
  override get message(): string {
    return this.problem;
  }
}

export type DispatchGateError = DispatchRefused | WorkbenchDispatchError;

/** The gates a dispatch passes before the business transaction runs (stories 30, 32; P04, R03). */
export const checkDispatch = (options: {
  readonly form: ReadonlyArray<DispatchFormField>;
  readonly input: DispatchInput;
  readonly snapshot: ExecutionSnapshot;
  readonly capabilities: WorkbenchCapabilities["Service"];
}): DispatchGateError | undefined => {
  if (options.snapshot.teamId.trim() === "") {
    return new DispatchRefused({ reason: "team", problem: "Select a team before dispatching." });
  }
  for (const field of options.form) {
    const value = options.input[field.id];
    if (field.required === true && (value === undefined || value.trim() === "")) {
      return new DispatchRefused({ reason: "input", problem: `"${field.label}" is required.` });
    }
  }
  for (const step of options.snapshot.steps) {
    if (!options.capabilities.instanceAvailable(step.agentInstanceId)) {
      return new DispatchRefused({
        reason: "limit",
        problem: `Step "${step.name}" cannot run: agent instance "${step.agentInstanceId}" is not available.`,
        stepId: step.id,
      });
    }
  }
  for (const limit of options.snapshot.hardLimits ?? []) {
    if (!options.capabilities.enforces(limit)) {
      const step = options.snapshot.steps.find((candidate) => candidate.id === limit.stepId);
      return new DispatchRefused({
        reason: "limit",
        problem: step
          ? `Step "${step.name}": agent instance "${step.agentInstanceId}" cannot guarantee ${limit.kind} hard-limit enforcement for "${limit.value}".`
          : `Step "${limit.stepId}" has no bound instance to enforce the ${limit.kind} hard limit "${limit.value}".`,
        stepId: limit.stepId,
      });
    }
  }
  const reviews =
    options.snapshot.reviews ?? (options.snapshot.review ? [options.snapshot.review] : []);
  if (options.snapshot.steps.length === 0 && reviews.length === 0) {
    return new DispatchRefused({
      reason: "structure",
      problem: "The snapshot has no steps to run.",
    });
  }
  const nodes = [
    ...options.snapshot.steps,
    ...reviews.map((review) => ({
      id: review.id ?? `review/${review.stepId}`,
      name: review.title,
      dependsOn: review.dependsOn ?? [review.stepId],
    })),
  ];
  const stepIds = new Set<string>();
  for (const step of nodes) {
    if (stepIds.has(step.id)) {
      return new DispatchRefused({
        reason: "structure",
        problem: `Two steps are both named "${step.id}".`,
        stepId: step.id,
      });
    }
    stepIds.add(step.id);
  }
  for (const step of nodes) {
    for (const up of step.dependsOn ?? []) {
      if (!stepIds.has(up)) {
        return new DispatchRefused({
          reason: "structure",
          problem: `Step "${step.name}" depends on "${up}", which does not exist.`,
          stepId: step.id,
        });
      }
    }
  }
  const ordering = layersOf(nodes);
  if (typeof ordering === "string") {
    return new DispatchRefused({
      reason: "structure",
      problem: `The snapshot is not runnable: ${ordering}.`,
    });
  }
  for (const review of reviews)
    if (!stepIds.has(review.stepId)) {
      return new DispatchRefused({
        reason: "structure",
        problem: `The review looks at step "${review.stepId}", which does not exist.`,
        stepId: review.stepId,
      });
    }
  // The briefs' placeholders must resolve from this dispatch's input or from an upstream step's
  // output, or a step would run with a template still in it.
  for (const step of options.snapshot.steps) {
    const upstream = new Set(step.dependsOn ?? []);
    for (const match of step.brief.matchAll(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g)) {
      const id = match[1];
      if (id === undefined) continue;
      if (options.input[id] === undefined && !upstream.has(id)) {
        return new DispatchRefused({
          reason: "structure",
          problem: `Step "${step.name}" uses {${id}}, which this dispatch's input and its upstreams do not have.`,
          stepId: step.id,
        });
      }
    }
  }
  return undefined;
};

export class WorkbenchDispatch extends Context.Service<
  WorkbenchDispatch,
  {
    /**
     * Register and start a task. A second call with the same dispatch key is the same task, and
     * returns the run it started. Refusals happen before anything is registered.
     */
    readonly dispatch: (command: {
      readonly dispatchKey: string;
      readonly form: ReadonlyArray<DispatchFormField>;
      readonly input: DispatchInput;
      readonly snapshot: ExecutionSnapshot;
      readonly materialIds?: readonly string[];
      readonly submittedBy?: string;
    }) => Effect.Effect<
      {
        readonly task: WorkbenchTask;
        readonly created: boolean;
        readonly runId: string | undefined;
      },
      DispatchGateError | WorkbenchTaskNotFound | Workflows.WorkflowError
    >;
    /**
     * Find what a restart left behind: launch the starts still in the outbox (the engine's own
     * idempotency makes this the same run), and settle tasks whose runs ended unobserved.
     */
    readonly recover: () => Effect.Effect<
      { readonly launched: number; readonly settled: number },
      WorkbenchTaskNotFound | Workflows.WorkflowError | WorkbenchDispatchError
    >;
  }
>()("t3/workbench/WorkbenchDispatch") {}

/** A run status that will not change again unless a person resumes it. */
const SETTLES = new Set<WorkflowRunStatus>(["completed", "stopped", "skipped", "cancelled"]);
const settles = (status: WorkflowRunStatus) => SETTLES.has(status);

export const layer = Layer.effect(
  WorkbenchDispatch,
  Effect.gen(function* () {
    const store = yield* WorkbenchDispatchStore;
    const capabilities = yield* WorkbenchCapabilities;
    const workflows = yield* Workflows.Workflows;
    const files = yield* Effect.serviceOption(WorkbenchFiles.WorkbenchFiles);
    // The layer's own scope: settlement watchers outlive the dispatch call that forked them,
    // and end only when the server (or a test harness) lets the layer go.
    const watchScope = yield* Effect.scope;
    const watching = new Set<string>();

    /** Start the executor for an intent, then record the run. Same key is the same run. */
    const launch = Effect.fn("WorkbenchDispatch.launch")(function* (intent: {
      readonly dispatchKey: string;
      readonly executorName: string;
      readonly executorVersion: number;
      readonly input: DispatchInput;
      readonly snapshot: ExecutionSnapshot;
      readonly taskId: string;
      readonly materialIds?: readonly string[] | undefined;
      readonly submittedBy?: string | undefined;
    }) {
      if (intent.submittedBy !== undefined && Option.isSome(files)) {
        yield* files.value
          .capture({
            projectId: intent.snapshot.projectId,
            taskId: intent.taskId,
            actor: { kind: "workbench-admin", userId: intent.submittedBy },
            materialIds: intent.materialIds ?? [],
          })
          .pipe(Effect.mapError((error) => new WorkbenchDispatchError({ problem: error.message })));
      } else if ((intent.materialIds?.length ?? 0) > 0) {
        return yield* new WorkbenchDispatchError({
          problem: "Authenticated workbench file storage is required for attachments.",
        });
      }
      return yield* Effect.flatMap(
        workflows.start(
          intent.executorName,
          // The executor reads validated data only: the pinned snapshot and the form's values.
          new ExecutorPayload({
            snapshot: intent.snapshot,
            input: intent.input,
            ...(intent.submittedBy === undefined
              ? {}
              : {
                  materials: {
                    projectId: intent.snapshot.projectId,
                    taskId: intent.taskId,
                    ownerId: intent.submittedBy,
                    materialIds: intent.materialIds ?? [],
                  },
                }),
          }),
          {
            // The dispatch key is the run's idempotency key: retry is one run, never a second.
            idempotencyKey: intent.dispatchKey,
            version: intent.executorVersion,
          },
        ),
        (started) => store.markLaunched(intent.dispatchKey, started.runId),
      );
    });

    const settlementOf = (
      status: WorkflowRunStatus,
      result: unknown,
      detail: string | null,
    ): RunSettlement => {
      if (status === "completed" && typeof result === "object" && result !== null) {
        const outcome = decodeOutcome(result);
        if (Option.isSome(outcome)) return { kind: "completed", result: outcome.value };
      }
      return { kind: "failed", reason: detail ?? `the run ended as ${status}` };
    };

    const settleTask = Effect.fn("WorkbenchDispatch.settleTask")(
      function* (taskId: string, runId: string, settlement: RunSettlement) {
        const task = yield* store.get(taskId);
        if (task.status === "completed" || task.status === "failed") return;
        if (
          settlement.kind === "completed" &&
          task.submittedBy !== undefined &&
          Option.isSome(files)
        ) {
          const outcome = yield* files.value.finalize({
            projectId: task.projectId,
            taskId,
            attemptId: runId,
            actor: { kind: "workbench-admin", userId: task.submittedBy },
            summary: settlement.result.summary,
            text: settlement.result.text,
            files: (settlement.result.files ?? []).map(({ materialId, name }) => ({
              materialId,
              ...(name === undefined ? {} : { name }),
            })),
          });
          if (!outcome.committed)
            return yield* new WorkbenchFiles.WorkbenchFilesError({
              code: "unavailable",
              message: "Formal delivery is still pending.",
              ...(outcome.retryable ? { retryable: true as const } : {}),
            });
          return;
        }
        yield* store.settle(taskId, settlement);
      },
      Effect.catchDefect((cause) =>
        isSqliteContention(cause)
          ? Effect.fail(
              new WorkbenchFiles.WorkbenchFilesError({
                code: "unavailable",
                message: "Task storage is busy.",
                retryable: true,
              }),
            )
          : Effect.die(cause),
      ),
      Effect.retry({
        while: (error: WorkbenchFiles.WorkbenchFilesError | WorkbenchTaskNotFound) =>
          error._tag === "WorkbenchFilesError" && error.retryable === true,
        times: 4,
        schedule: Schedule.exponential("100 millis"),
      }),
      Effect.catchTags({
        WorkbenchFilesError: (error) =>
          Effect.fail(new WorkbenchDispatchError({ problem: error.message })),
      }),
    );
    const settleFromRun = (taskId: string, runId: string) =>
      Effect.flatMap(
        workflows.waitFor(runId, (run) => settles(run.status)),
        (ended) =>
          settleTask(taskId, runId, settlementOf(ended.status, ended.result, ended.detail)),
      );
    const watch = Effect.fn("WorkbenchDispatch.watch")(function* (taskId: string, runId: string) {
      if (watching.has(taskId)) return;
      watching.add(taskId);
      yield* Effect.forkIn(
        settleFromRun(taskId, runId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Workbench task settlement remains pending", {
              taskId,
              cause: error,
            }),
          ),
          Effect.ensuring(Effect.sync(() => watching.delete(taskId))),
        ),
        watchScope,
        { startImmediately: true },
      );
    });

    return WorkbenchDispatch.of({
      dispatch: Effect.fn("WorkbenchDispatch.dispatch")(function* (command) {
        // A key that already registered is that task, whatever the retried call brings and
        // however the organization changed since: the gates run for new tasks only (A05, D08).
        const known = yield* store.byKey(command.dispatchKey);
        if (known !== undefined) {
          if (known.submittedBy !== command.submittedBy)
            return yield* new WorkbenchDispatchError({
              problem: "The dispatch key belongs to another owner.",
            });
          if (known.runId !== undefined) {
            if (known.status === "launched") yield* watch(known.taskId, known.runId);
            return { task: known, created: false, runId: known.runId };
          }
          // A committed but unlaunched dispatch starts the payload it recorded, not this call's.
          const intent = yield* store.intent(command.dispatchKey);
          yield* launch(
            intent ?? {
              dispatchKey: known.dispatchKey,
              executorName: known.executorName,
              executorVersion: known.executorVersion,
              input: known.input,
              snapshot: known.snapshot,
              taskId: known.taskId,
              materialIds: known.materialIds,
              submittedBy: known.submittedBy,
            },
          );
          const relaunched = yield* store.byKey(command.dispatchKey);
          const runId = relaunched?.runId;
          if (runId !== undefined) {
            yield* watch(known.taskId, runId);
          }
          return { task: relaunched ?? known, created: false, runId };
        }
        const refused = checkDispatch({
          form: command.form,
          input: command.input,
          snapshot: command.snapshot,
          capabilities,
        });
        if (refused !== undefined) return yield* refused;
        if (
          (command.materialIds?.length ?? 0) > 20 ||
          ((command.materialIds?.length ?? 0) > 0 &&
            (!command.submittedBy?.trim() || Option.isNone(files)))
        )
          return yield* new WorkbenchDispatchError({
            problem: "Authenticated workbench file storage is required for attachments.",
          });
        if (Option.isSome(files)) {
          for (const field of command.form) {
            if (
              field.kind === "file" &&
              command.input[field.id] &&
              !command.materialIds?.includes(command.input[field.id]!)
            )
              return yield* new DispatchRefused({
                reason: "input",
                problem: `"${field.label}" must reference an uploaded material.`,
              });
          }
        }
        const { task, created } = yield* store.register({
          dispatchKey: command.dispatchKey,
          // The snapshot's version is the record's version: one source of truth.
          workflowVersionId: command.snapshot.workflowVersionId,
          input: command.input,
          snapshot: command.snapshot,
          ...(command.materialIds === undefined ? {} : { materialIds: command.materialIds }),
          ...(command.submittedBy === undefined ? {} : { submittedBy: command.submittedBy }),
        });
        const intent = yield* store.intent(task.dispatchKey);
        yield* launch(
          intent ?? {
            dispatchKey: task.dispatchKey,
            executorName: task.executorName,
            executorVersion: task.executorVersion,
            input: command.input,
            snapshot: command.snapshot,
            taskId: task.taskId,
            materialIds: task.materialIds,
            submittedBy: task.submittedBy,
          },
        );
        const launched = yield* store.byKey(task.dispatchKey);
        const runId = launched?.runId;
        if (runId !== undefined) {
          yield* watch(task.taskId, runId);
        }
        return { task: launched ?? task, created, runId };
      }),
      recover: Effect.fn("WorkbenchDispatch.recover")(function* () {
        const intents = yield* store.intents;
        for (const intent of intents) {
          yield* launch(intent).pipe(
            // A start the server cannot take yet stays in the outbox, still recoverable,
            // rather than losing a committed task over a launch that cannot go.
            Effect.ignore,
          );
        }
        const unsettled = yield* store.unsettled;
        let settled = 0;
        for (const task of unsettled) {
          if (task.runId === undefined) continue;
          const found = yield* Effect.result(workflows.get(task.runId));
          if (!Result.isSuccess(found)) continue;
          const run = found.success.run;
          if (!settles(run.status)) {
            // The run came back still going: keep watching it so it settles on its own.
            // The watcher rides the layer's scope, so recovery's caller may end freely.
            yield* watch(task.taskId, task.runId);
            continue;
          }
          const settlement = yield* settleTask(
            task.taskId,
            task.runId,
            settlementOf(run.status, run.result, run.detail),
          ).pipe(Effect.result);
          if (Result.isSuccess(settlement)) settled++;
          else
            yield* Effect.logWarning("Workbench task settlement remains pending", {
              taskId: task.taskId,
              cause: settlement.failure,
            });
        }
        return { launched: intents.length, settled };
      }),
    });
  }),
);
