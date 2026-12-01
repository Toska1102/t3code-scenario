// The workbench dispatch store: one business transaction registers a task, its dispatch receipt
// and its launch intent, so a rollback leaves nothing for the runtime to start. It rides the
// workflow runtime's own transactional key-value store, so dispatch state shares the SQLite
// database and its durability with the runs it starts.
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import { tombstoneTable } from "../../../../packages/workbench-adapters/src/sqlite/tombstones.ts";

import { KeyValues } from "../workflows/stepServices.ts";

import {
  type DispatchInput,
  EXECUTOR_NAME,
  EXECUTOR_VERSION,
  type ExecutionSnapshot,
  ExecutorOutcome,
  FormalResult,
  LaunchIntent,
  WorkbenchTask,
  WorkbenchTaskNotFound,
} from "./WorkbenchSchema.ts";

const TASK_PREFIX = "workbench/task/";
const BY_KEY_PREFIX = "workbench/by-key/";
const INTENT_PREFIX = "workbench/intent/";
/** Fixed per task: a retry of the same save writes this same result (story 40). */
export const resultIdOf = (taskId: string) => `result/${taskId}`;

/** The result of a finished run, as `settle` takes it. */
export type RunSettlement =
  | { readonly kind: "completed"; readonly result: ExecutorOutcome }
  | { readonly kind: "failed"; readonly reason: string };

export class WorkbenchDispatchStore extends Context.Service<
  WorkbenchDispatchStore,
  {
    /**
     * Register a task with its launch intent as one transaction. The same dispatch key again
     * returns the task already registered and creates nothing.
     */
    readonly register: (dispatch: {
      readonly dispatchKey: string;
      readonly workflowVersionId: string;
      readonly input: DispatchInput;
      readonly snapshot: ExecutionSnapshot;
      readonly materialIds?: readonly string[];
      readonly submittedBy?: string;
    }) => Effect.Effect<{ readonly task: WorkbenchTask; readonly created: boolean }>;
    /** The task a dispatch key registered, when one did. */
    readonly byKey: (dispatchKey: string) => Effect.Effect<WorkbenchTask | undefined>;
    readonly get: (taskId: string) => Effect.Effect<WorkbenchTask, WorkbenchTaskNotFound>;
    readonly isVisible: (projectId: string, taskId?: string) => Effect.Effect<boolean>;
    /** The formal result of a task, when it has been saved. */
    readonly result: (taskId: string) => Effect.Effect<FormalResult | undefined>;
    /** Record the run a launch started, and take the intent out of the outbox. */
    readonly markLaunched: (
      dispatchKey: string,
      runId: string,
    ) => Effect.Effect<void, WorkbenchTaskNotFound>;
    /** Intents still waiting for their external start, oldest first. */
    readonly intents: Effect.Effect<ReadonlyArray<LaunchIntent>>;
    /** The intent one dispatch key committed, when it has not launched yet. */
    readonly intent: (dispatchKey: string) => Effect.Effect<LaunchIntent | undefined>;
    /** Tasks launched but not settled, for recovery after a restart. */
    readonly unsettled: Effect.Effect<ReadonlyArray<WorkbenchTask>>;
    readonly subscribe: Effect.Effect<Stream.Stream<string>, never, Scope.Scope>;
    /**
     * Settle a launched task from how its run ended. Completing saves the formal result and
     * completes the task as one transaction; a task already settled is left as it is.
     */
    readonly settle: (
      taskId: string,
      settlement: RunSettlement,
    ) => Effect.Effect<void, WorkbenchTaskNotFound>;
  }
>()("t3/workbench/WorkbenchDispatchStore") {}

// Records are written only by this store and read back validated, so a record some older
// version wrote cannot smuggle the wrong shape into the runtime.
const taskCodec = Schema.fromJsonString(WorkbenchTask);
const intentCodec = Schema.fromJsonString(LaunchIntent);
const resultCodec = Schema.fromJsonString(FormalResult);
const decodeTask = Schema.decodeUnknownSync(taskCodec);
const decodeIntent = Schema.decodeUnknownSync(intentCodec);
const decodeResult = Schema.decodeUnknownSync(resultCodec);
// Kept at module scope: encoding is pure, and the codecs above own every shape.
const encodeTask = Schema.encodeSync(taskCodec);
const encodeIntent = Schema.encodeSync(intentCodec);
const encodeResult = Schema.encodeSync(resultCodec);

export const layer = Layer.effect(
  WorkbenchDispatchStore,
  Effect.gen(function* () {
    const keyValues = yield* KeyValues;
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(tombstoneTable).pipe(Effect.orDie);
    const random = yield* SecureRandom.SecureRandom;
    const changes = yield* PubSub.unbounded<string>();
    const now = Effect.map(DateTime.now, DateTime.formatIso);

    const readTask = (taskId: string): Effect.Effect<WorkbenchTask | undefined> =>
      Effect.map(keyValues.get(`${TASK_PREFIX}${taskId}`), (text) =>
        text === undefined ? undefined : decodeTask(text),
      );
    const writeTask = (task: WorkbenchTask) =>
      keyValues.set(`${TASK_PREFIX}${task.taskId}`, encodeTask(task));

    const taskIdOf = (dispatchKey: string) =>
      Effect.map(keyValues.get(`${BY_KEY_PREFIX}${dispatchKey}`), (id) => id);

    const isVisible = Effect.fn("WorkbenchDispatchStore.isVisible")(function* (
      projectId: string,
      taskId?: string,
    ) {
      const rows = yield* sql`SELECT 1 FROM workbench_tombstones
        WHERE (kind = 'project' AND id = ${projectId}) OR (kind = 'manual' AND id = ${taskId ?? null})
        LIMIT 1`.pipe(Effect.orDie);
      return rows.length === 0;
    });
    const get = Effect.fn("WorkbenchDispatchStore.get")(function* (taskId: string) {
      const task = yield* readTask(taskId);
      if (!task || !(yield* isVisible(task.projectId, taskId)))
        return yield* new WorkbenchTaskNotFound({ taskId });
      return task;
    });

    return WorkbenchDispatchStore.of({
      register: Effect.fn("WorkbenchDispatchStore.register")((dispatch) =>
        keyValues.transaction(
          Effect.gen(function* () {
            const knownId = yield* taskIdOf(dispatch.dispatchKey);
            if (knownId !== undefined) {
              const known = yield* readTask(knownId);
              if (known !== undefined) return { task: known, created: false };
            }
            const at = yield* now;
            const taskId = yield* random.uuidV4();
            const task = new WorkbenchTask({
              taskId,
              dispatchKey: dispatch.dispatchKey,
              projectId: dispatch.snapshot.projectId,
              teamId: dispatch.snapshot.teamId,
              workflowVersionId: dispatch.workflowVersionId,
              executorName: EXECUTOR_NAME,
              executorVersion: EXECUTOR_VERSION,
              input: dispatch.input,
              snapshot: dispatch.snapshot,
              ...(dispatch.materialIds === undefined ? {} : { materialIds: dispatch.materialIds }),
              ...(dispatch.submittedBy === undefined ? {} : { submittedBy: dispatch.submittedBy }),
              status: "registered",
              createdAt: at,
              updatedAt: at,
            });
            yield* writeTask(task);
            yield* keyValues.set(`${BY_KEY_PREFIX}${dispatch.dispatchKey}`, taskId);
            yield* keyValues.set(
              `${INTENT_PREFIX}${dispatch.dispatchKey}`,
              encodeIntent(
                new LaunchIntent({
                  dispatchKey: dispatch.dispatchKey,
                  taskId,
                  executorName: task.executorName,
                  executorVersion: task.executorVersion,
                  input: dispatch.input,
                  snapshot: dispatch.snapshot,
                  ...(dispatch.materialIds === undefined
                    ? {}
                    : { materialIds: dispatch.materialIds }),
                  ...(dispatch.submittedBy === undefined
                    ? {}
                    : { submittedBy: dispatch.submittedBy }),
                }),
              ),
            );
            return { task, created: true };
          }),
        ),
      ),
      byKey: Effect.fn("WorkbenchDispatchStore.byKey")((dispatchKey) =>
        Effect.flatMap(taskIdOf(dispatchKey), (id) =>
          id === undefined ? Effect.undefined : readTask(id),
        ),
      ),
      get,
      isVisible,
      result: Effect.fn("WorkbenchDispatchStore.result")((taskId) =>
        Effect.map(keyValues.get(`workbench/result/${taskId}`), (text) =>
          text === undefined ? undefined : decodeResult(text),
        ),
      ),
      subscribe: Effect.map(PubSub.subscribe(changes), Stream.fromSubscription),
      markLaunched: Effect.fn("WorkbenchDispatchStore.markLaunched")((dispatchKey, runId) =>
        keyValues
          .transaction(
            Effect.gen(function* () {
              const id = yield* taskIdOf(dispatchKey);
              if (id === undefined) {
                return yield* new WorkbenchTaskNotFound({ taskId: dispatchKey });
              }
              const task = yield* readTask(id);
              if (task === undefined) return yield* new WorkbenchTaskNotFound({ taskId: id });
              if (task.runId !== undefined) return;
              const at = yield* now;
              yield* writeTask(
                new WorkbenchTask({ ...task, status: "launched", runId, updatedAt: at }),
              );
              yield* keyValues.delete(`${INTENT_PREFIX}${dispatchKey}`);
              return id;
            }),
          )
          .pipe(
            Effect.tap((id) => (id === undefined ? Effect.void : PubSub.publish(changes, id))),
            Effect.asVoid,
          ),
      ),
      intents: Effect.map(keyValues.list(INTENT_PREFIX), (rows) =>
        rows.map((row) => decodeIntent(row.valueJson)),
      ),
      intent: Effect.fn("WorkbenchDispatchStore.intent")((dispatchKey) =>
        Effect.map(keyValues.get(`${INTENT_PREFIX}${dispatchKey}`), (text) =>
          text === undefined ? undefined : decodeIntent(text),
        ),
      ),
      unsettled: Effect.map(keyValues.list(TASK_PREFIX), (rows) =>
        rows.map((row) => decodeTask(row.valueJson)).filter((task) => task.status === "launched"),
      ),
      settle: Effect.fn("WorkbenchDispatchStore.settle")((taskId, settlement) =>
        keyValues
          .transaction(
            Effect.gen(function* () {
              const task = yield* get(taskId);
              if (task.status === "completed" || task.status === "failed") return;
              const at = yield* now;
              if (settlement.kind === "completed") {
                yield* keyValues.set(
                  `workbench/result/${taskId}`,
                  encodeResult(
                    new FormalResult({
                      resultId: resultIdOf(taskId),
                      taskId,
                      summary: settlement.result.summary,
                      text: settlement.result.text,
                      savedAt: at,
                    }),
                  ),
                );
                yield* writeTask(
                  new WorkbenchTask({ ...task, status: "completed", updatedAt: at }),
                );
                return true;
              }
              yield* writeTask(
                new WorkbenchTask({
                  ...task,
                  status: "failed",
                  failureReason: settlement.reason,
                  updatedAt: at,
                }),
              );
              return true;
            }),
          )
          .pipe(
            Effect.tap((changed) => (changed ? PubSub.publish(changes, taskId) : Effect.void)),
            Effect.asVoid,
          ),
      ),
    });
  }),
);
