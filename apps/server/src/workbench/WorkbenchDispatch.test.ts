import { layersOf } from "../../../../packages/workbench-core/src/tasks/domain/ExecutionLayers.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type {
  WorkbenchSavedReceipt,
  WorkbenchTaskMaterials,
  WorkflowRun,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { LockTimeoutError, SqlError } from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import { ProjectRepository } from "@t3tools/workbench-core";
import * as WorkbenchFiles from "./files/WorkbenchFiles.ts";
import { layerTasks } from "./files/bootstrap.ts";
import { resolveAttachmentPathById } from "../attachmentStore.ts";

import { layerKeyValues } from "../workflows/stepServices.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import { unavailable, WorkflowForge } from "../workflows/WorkflowForge.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { WorkflowAgentError } from "../workflows/WorkflowAgents.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import { ExecutorPayload, workbenchExecutor } from "../workflows/workbenchExecutor.ts";
import {
  WorkbenchDispatch,
  WorkbenchCapabilities,
  layer as workbenchDispatchLayer,
} from "./WorkbenchDispatch.ts";
import {
  WorkbenchDispatchStore,
  layer as workbenchDispatchStoreLayer,
} from "./WorkbenchDispatchStore.ts";
import {
  DispatchFormDefinition,
  ExecutionSnapshot,
  HardLimit,
  SnapshotReview,
  SnapshotStep,
} from "./WorkbenchSchema.ts";

/** An agent seam that finishes every turn at once, saying back the prompt it was given. */
const immediateAgents = () => {
  const prompts = new Map<string, string>();
  const materials = new Map<string, WorkbenchTaskMaterials>();
  let failure: WorkflowAgentError | undefined;
  const service = WorkflowAgents.of({
    start: (input) =>
      Effect.map(
        Effect.sync(() => {
          prompts.set(input.key, input.prompt);
          if (input.materials !== undefined) materials.set(input.key, input.materials);
        }),
        () => ({
          threadId: `thread/${input.key}`,
          turnId: input.key,
        }),
      ),
    result: (turn) => {
      if (failure) return Effect.fail(failure);
      const reply = prompts.get(turn.turnId) ?? "";
      // With a `returns`, the step reads the structured `output`, not the reply.
      return Effect.succeed({ ending: "completed" as const, detail: "", reply, output: reply });
    },
    interrupt: () => Effect.succeed("ended" as const),
  });
  return {
    service,
    prompts,
    materials,
    setFailure: (error?: WorkflowAgentError) => {
      failure = error;
    },
  };
};

// The executor never touches the forge; the engine only needs the service to exist.
const noForge = Layer.succeed(WorkflowForge, unavailable);

const everyCapabilityHolds = Layer.succeed(
  WorkbenchCapabilities,
  WorkbenchCapabilities.of({ enforces: () => true, instanceAvailable: () => true }),
);
// Instances are up, but nothing is proven enforceable: the hard-limit gate must refuse.
const limitsUnenforceable = Layer.succeed(
  WorkbenchCapabilities,
  WorkbenchCapabilities.of({ enforces: () => false, instanceAvailable: () => true }),
);

const resumeForm = new DispatchFormDefinition({
  title: "派发简历审核",
  description: "使用简历审核 v1。每次填写岗位、要求和简历，提交后创建独立任务。",
  fields: [
    { id: "role", label: "岗位", kind: "shortText", required: true },
    { id: "requirements", label: "岗位要求", kind: "longText", required: true },
    { id: "resume", label: "待审核简历", kind: "file", required: true },
  ],
});

const snapshot = (overrides?: Partial<ConstructorParameters<typeof ExecutionSnapshot>[0]>) =>
  new ExecutionSnapshot({
    workflowVersionId: "resume-review@1",
    teamId: "team-1",
    projectId: "proj-1",
    steps: [
      new SnapshotStep({
        id: "criteria",
        name: "明确岗位审核标准",
        agentInstanceId: "inst-1",
        model: "m",
        brief: "为岗位 {role} 制定审核标准，要求：{requirements}。",
      }),
      new SnapshotStep({
        id: "screen",
        name: "初审简历",
        agentInstanceId: "inst-1",
        model: "m",
        brief: "用已定标准初审简历 {resume}。",
        dependsOn: ["criteria"],
      }),
    ],
    ...overrides,
  });

const input = { role: "产品经理", requirements: "需求调研、产品规划", resume: "li-si.pdf" };

/** The engine, the store and the dispatch service over one SQLite file, as a server would be. */
const harness = Effect.fnUntraced(function* (
  capabilities: Layer.Layer<WorkbenchCapabilities> = everyCapabilityHolds,
  withFiles = false,
  beforeFinalize?: (taskId: string) => Effect.Effect<void, WorkbenchFiles.WorkbenchFilesError>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workbench-" });
  const database = NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") });
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
    ),
    database,
  );
  const agents = immediateAgents();
  const storeLayer = workbenchDispatchStoreLayer.pipe(
    Layer.provide(layerKeyValues),
    Layer.provide(database),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
  // Built once, so a test can look at tasks through the store itself.
  const store = yield* Effect.map(Layer.build(storeLayer), (context) =>
    Context.get(context, WorkbenchDispatchStore),
  );
  const files = WorkbenchFiles.layerAt({ storageRoot: path.join(directory, "files") }).pipe(
    Layer.provide(layerTasks),
    Layer.provide(WorkflowStore.layer),
    Layer.provide(database),
    Layer.provide(Layer.succeed(WorkbenchDispatchStore, store)),
    Layer.provide(
      Layer.mock(ProjectRepository.ProjectRepository)({
        findById: () => Effect.succeed({ id: "proj-1" } as never),
      }),
    ),
  );
  const dispatchBase = workbenchDispatchLayer.pipe(
    Layer.provide(Layer.succeed(WorkbenchDispatchStore, store)),
    Layer.provide(capabilities),
  );
  const dispatchFiles =
    beforeFinalize === undefined
      ? files
      : Layer.effect(
          WorkbenchFiles.WorkbenchFiles,
          Effect.map(WorkbenchFiles.WorkbenchFiles, (service) =>
            WorkbenchFiles.WorkbenchFiles.of({
              ...service,
              finalize: (command) =>
                Effect.suspend(() => beforeFinalize(command.taskId)).pipe(
                  Effect.andThen(service.finalize(command)),
                ),
            }),
          ),
        ).pipe(Layer.provide(files));
  const dispatch = withFiles ? dispatchBase.pipe(Layer.provideMerge(dispatchFiles)) : dispatchBase;
  // One database file, so a second engine built from it is the server after a restart.
  const engine = WorkflowEngine.layer([workbenchExecutor]).pipe(
    Layer.provide(Layer.succeed(WorkflowAgents, agents.service)),
    Layer.provide(noForge),
    Layer.provide(database),
    Layer.provide(NodeCrypto.layer),
  );
  const all = Layer.provideMerge(dispatch, engine);
  // The engine polls on the clock, so a test races its work against the clock moving.
  const boot = <A, E, R>(use: Effect.Effect<A, E, R | WorkbenchDispatch | Workflows.Workflows>) =>
    Effect.raceFirst(
      Effect.scoped(Effect.provide(use, all)),
      Effect.forever(TestClock.adjust("1 second")),
    );
  return { agents, boot, store, files, directory, database };
});

const ended = (run: { readonly status: string }) =>
  run.status !== "running" && run.status !== "waiting";

it.effect(
  "task-page delivery retry recovers the pinned output after settlement retries exhaust without a receipt",
  () =>
    Effect.gen(function* () {
      let attempts = 0;
      const {
        boot,
        store,
        agents,
        files: fileLayer,
      } = yield* harness(everyCapabilityHolds, true, () => {
        attempts++;
        return Effect.fail(
          new WorkbenchFiles.WorkbenchFilesError({
            code: "unavailable",
            message: "Receipt storage is busy",
            retryable: true,
          }),
        );
      });
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const dispatch = yield* WorkbenchDispatch;
          const files = yield* WorkbenchFiles.WorkbenchFiles;
          const registered = yield* store.register({
            dispatchKey: "receipt-less-delivery",
            workflowVersionId: "resume-review@1",
            input,
            snapshot: snapshot({
              review: new SnapshotReview({ title: "Required review", stepId: "screen" }),
            }),
            submittedBy: "owner",
          });
          const started = yield* workflows.start(
            registered.task.executorName,
            new ExecutorPayload({ snapshot: registered.task.snapshot, input }),
            {
              idempotencyKey: registered.task.dispatchKey,
              version: registered.task.executorVersion,
            },
          );
          yield* store.markLaunched(registered.task.dispatchKey, started.runId);
          yield* workflows.waitFor(started.runId, (current) => current.detail === "review/screen");
          const scope = {
            projectId: registered.task.projectId,
            taskId: registered.task.taskId,
            actor: { kind: "workbench-admin" as const, userId: "reviewer" },
          };
          const premature = yield* files.retry(scope).pipe(Effect.result);
          assert.isTrue(Result.isFailure(premature));
          yield* workflows.answer(
            started.runId,
            "review/screen",
            { choice: "approve" },
            { label: "Reviewer" },
          );
          const run = yield* workflows.waitFor(
            started.runId,
            (current) => current.status === "completed",
          );
          const reviewed = (yield* workflows.get(started.runId)).steps;
          assert.deepEqual(yield* dispatch.recover(), { launched: 0, settled: 0 });
          assert.equal(attempts, 5);
          const foreign = yield* store.register({
            dispatchKey: "other-dispatch",
            workflowVersionId: "resume-review@1",
            input,
            snapshot: snapshot(),
            submittedBy: "owner",
          });
          yield* store.markLaunched(foreign.task.dispatchKey, started.runId);
          const wrongRun = yield* files
            .retry({ ...scope, taskId: foreign.task.taskId })
            .pipe(Effect.result);
          assert.isTrue(Result.isFailure(wrongRun));
          assert.isUndefined((yield* files.result(scope)).receipt);
          assert.equal((yield* store.get(scope.taskId)).status, "launched");
          const executed = agents.prompts.size;
          const recovered = yield* files.retry(scope);
          assert.isTrue(recovered.committed);
          assert.equal(recovered.receipt.attemptId, started.runId);
          assert.equal(recovered.receipt.state, "saved");
          assert.containSubset(recovered.receipt, run.result);
          assert.deepEqual(yield* files.retry(scope), recovered);
          assert.equal(agents.prompts.size, executed);
          assert.deepEqual((yield* workflows.get(started.runId)).steps, reviewed);
          assert.equal((yield* store.get(scope.taskId)).status, "completed");
        }).pipe(Effect.provide(fileLayer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a broken formal delivery does not block recovery of unrelated completed tasks", () =>
  Effect.gen(function* () {
    let failedTask: string | undefined;
    let failedAttempts = 0;
    const { boot, store } = yield* harness(everyCapabilityHolds, true, (taskId) => {
      if (taskId !== failedTask) return Effect.void;
      failedAttempts++;
      return Effect.fail(
        new WorkbenchFiles.WorkbenchFilesError({
          code: "unavailable",
          message: "Delivery storage is unavailable",
        }),
      );
    });
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const workbench = yield* WorkbenchDispatch;
        const tasks = [];
        for (const key of ["broken-delivery", "healthy-delivery"]) {
          const registered = yield* store.register({
            dispatchKey: key,
            workflowVersionId: "resume-review@1",
            input,
            snapshot: snapshot(),
            submittedBy: "owner",
          });
          const started = yield* workflows.start(
            "t3-workbench/task-executor",
            new ExecutorPayload({ snapshot: registered.task.snapshot, input }),
            { idempotencyKey: key, version: registered.task.executorVersion },
          );
          yield* store.markLaunched(key, started.runId);
          yield* workflows.waitFor(started.runId, (run) => run.status === "completed");
          tasks.push(registered.task);
        }
        failedTask = tasks[0]!.taskId;
        const recovery = yield* workbench.recover();
        assert.deepEqual(recovery, { launched: 0, settled: 1 });
        assert.equal(failedAttempts, 1);
        assert.equal((yield* store.get(tasks[0]!.taskId)).status, "launched");
        assert.isUndefined(yield* store.result(tasks[0]!.taskId));
        assert.equal((yield* store.get(tasks[1]!.taskId)).status, "completed");
        const healthy = yield* store.result(tasks[1]!.taskId);
        assert.isDefined(healthy);
        failedTask = undefined;
        yield* workbench.recover();
        assert.equal((yield* store.get(tasks[0]!.taskId)).status, "completed");
        assert.deepEqual(yield* store.result(tasks[1]!.taskId), healthy);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "the dispatch watcher retries a busy result save and a busy task commit on the same run",
  () =>
    Effect.gen(function* () {
      const { store, directory, database } = yield* harness();
      const path = yield* Path.Path;
      const ended = yield* Deferred.make<WorkflowRun>();
      const saveBlocked = yield* Deferred.make<void>();
      const commitBlocked = yield* Deferred.make<WorkbenchSavedReceipt>();
      const completed = yield* Deferred.make<WorkbenchSavedReceipt>();
      const busy = new SqlError({
        reason: new LockTimeoutError({ cause: new Error("SQLite busy") }),
      });
      let blockSave = false;
      let blockCommit = true;
      let starts = 0;
      let finalizations = 0;
      const storeLayer = Layer.succeed(WorkbenchDispatchStore, store);
      const files = WorkbenchFiles.layerAt({ storageRoot: path.join(directory, "files") }).pipe(
        Layer.updateService(WorkbenchFiles.WorkbenchFileTasks, (tasks) => ({
          ...tasks,
          complete: (receipt) =>
            Effect.suspend(() => {
              if (!blockCommit) return tasks.complete(receipt);
              blockCommit = false;
              return Effect.die(busy);
            }),
        })),
        Layer.provide(layerTasks),
        Layer.provide(WorkflowStore.layer),
        Layer.provide(database),
        Layer.provide(storeLayer),
        Layer.provide(
          Layer.mock(ProjectRepository.ProjectRepository)({
            findById: () =>
              Effect.suspend(() => {
                if (!blockSave) return Effect.succeed({ id: "proj-1" } as never);
                blockSave = false;
                return Effect.fail(
                  new ProjectRepository.ProjectRepositoryError({
                    operation: "findById",
                    cause: busy,
                  }),
                );
              }),
          }),
        ),
      );
      const observedFiles = Layer.effect(
        WorkbenchFiles.WorkbenchFiles,
        Effect.map(
          WorkbenchFiles.WorkbenchFiles,
          (service) =>
            ({
              ...service,
              finalize: (command) =>
                Effect.suspend(() => {
                  finalizations++;
                  return service.finalize(command);
                }).pipe(
                  Effect.tapError((error) => {
                    assert.isTrue(error.retryable);
                    return Deferred.succeed(saveBlocked, undefined);
                  }),
                  Effect.tap((outcome) => {
                    assert.equal(outcome.receipt.state, "saved");
                    if (outcome.committed) return Deferred.succeed(completed, outcome.receipt);
                    assert.isTrue(outcome.retryable);
                    return Deferred.succeed(commitBlocked, outcome.receipt);
                  }),
                ),
            }) satisfies WorkbenchFiles.WorkbenchFiles["Service"],
        ),
      ).pipe(Layer.provide(files));
      const context = yield* Layer.build(
        workbenchDispatchLayer.pipe(
          Layer.provide(storeLayer),
          Layer.provide(everyCapabilityHolds),
          Layer.provide(observedFiles),
          Layer.provide(
            Layer.succeed(Workflows.Workflows, {
              ...Workflows.off,
              start: () =>
                Effect.sync(() => {
                  starts++;
                  return { runId: "run" };
                }),
              waitFor: () => Deferred.await(ended),
            }),
          ),
        ),
      );
      const dispatch = Context.get(context, WorkbenchDispatch);
      const { task } = yield* dispatch.dispatch({
        dispatchKey: "retry-delivery",
        form: [],
        input,
        snapshot: snapshot(),
        submittedBy: "owner",
      });
      blockSave = true;
      yield* Deferred.succeed(ended, {
        runId: "run",
        workflow: task.executorName,
        version: task.executorVersion,
        title: "Result",
        status: "completed",
        detail: null,
        result: { summary: "Report", text: "Generated output" },
        pauses: 0,
        retired: false,
        resumesAt: null,
        parentRunId: null,
        parentStep: null,
        startedAt: task.createdAt,
        updatedAt: task.updatedAt,
        endedAt: task.updatedAt,
      });
      yield* Deferred.await(saveBlocked);
      assert.equal((yield* store.get(task.taskId)).status, "launched");
      yield* TestClock.adjust("100 millis");
      const saved = yield* Deferred.await(commitBlocked);
      assert.equal((yield* store.get(task.taskId)).status, "launched");
      assert.isUndefined(yield* store.result(task.taskId));
      yield* TestClock.adjust("200 millis");
      assert.deepEqual(yield* Deferred.await(completed), saved);
      assert.equal((yield* store.get(task.taskId)).status, "completed");
      assert.equal((yield* store.result(task.taskId))?.text, "Generated output");
      assert.equal(starts, 1);
      assert.equal(finalizations, 3);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a paused provider step stays recoverable and completes after resume", () =>
  Effect.gen(function* () {
    const { boot, store, agents } = yield* harness();
    agents.setFailure(new WorkflowAgentError({ reason: "Provider disconnected" }));
    yield* boot(
      Effect.gen(function* () {
        const workbench = yield* WorkbenchDispatch;
        const workflows = yield* Workflows.Workflows;
        const dispatched = yield* workbench.dispatch({
          dispatchKey: "recover-paused",
          form: resumeForm.fields,
          input,
          snapshot: snapshot(),
        });
        yield* workflows.waitFor(dispatched.runId!, (run) => run.status === "paused");
        yield* workbench.recover();
        assert.equal((yield* store.get(dispatched.task.taskId)).status, "launched");
        agents.setFailure();
        yield* workflows.resume(dispatched.runId!);
        yield* workflows.waitFor(dispatched.runId!, (run) => run.status === "completed");
        yield* workbench.recover();
        assert.equal((yield* store.get(dispatched.task.taskId)).status, "completed");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "authenticated dispatch pins real materials, hands off bytes and verifies delivery before completing",
  () =>
    Effect.gen(function* () {
      const { boot, store, files, agents, directory } = yield* harness(everyCapabilityHolds, true);
      const fileSystem = yield* FileSystem.FileSystem;
      yield* boot(
        Effect.gen(function* () {
          const fileService = yield* WorkbenchFiles.WorkbenchFiles;
          const workbench = yield* WorkbenchDispatch;
          const workflows = yield* Workflows.Workflows;
          const actor = { kind: "workbench-admin", userId: "owner" } as const;
          const material = yield* fileService.stage({
            scope: { kind: "project", projectId: "proj-1" },
            actor,
            file: {
              name: "resume.txt",
              mimeType: "text/plain",
              bytes: new TextEncoder().encode("real applicant bytes"),
            },
          });
          const dispatched = yield* workbench.dispatch({
            dispatchKey: "durable-input",
            form: resumeForm.fields,
            input: { ...input, resume: material.materialId },
            snapshot: snapshot(),
            submittedBy: actor.userId,
            materialIds: [material.materialId],
          });
          yield* fileService.remove({
            projectId: "proj-1",
            actor,
            materialId: material.materialId,
          });
          const attachments = yield* fileService.handoff({
            projectId: "proj-1",
            taskId: dispatched.task.taskId,
            actor,
            materialIds: [material.materialId],
            threadId: "thread-durable",
          });
          const attachmentPath = resolveAttachmentPathById({
            attachmentsDir: `${directory}/files/attachments`,
            attachmentId: attachments[0]!.id,
          });
          assert.isNotNull(attachmentPath);
          assert.equal(yield* fileSystem.readFileString(attachmentPath!), "real applicant bytes");
          const endedRun = yield* workflows.waitFor(dispatched.runId!, ended);
          assert.equal(endedRun.status, "completed");
          yield* workbench.recover();
          assert.equal((yield* store.get(dispatched.task.taskId)).status, "completed");
          const result = yield* fileService.result({
            projectId: "proj-1",
            taskId: dispatched.task.taskId,
            actor,
          });
          assert.equal(result.receipt?.state, "saved");
          assert.isTrue(
            [...agents.materials.values()].every(
              (binding) =>
                binding.materialIds[0] === material.materialId &&
                binding.ownerId === "owner" &&
                binding.taskId === dispatched.task.taskId,
            ),
          );
          assert.isAbove(agents.materials.size, 0);
          const refused = yield* Effect.result(
            fileService.handoff({
              projectId: "proj-1",
              taskId: dispatched.task.taskId,
              actor: { kind: "workbench-admin", userId: "other" },
              materialIds: [material.materialId],
              threadId: "thread-other",
            }),
          );
          assert.isTrue(Result.isFailure(refused));
        }).pipe(Effect.provide(files)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a dispatch key is one task and one run, pinned to the exact versions it recorded", () =>
  Effect.gen(function* () {
    const { boot, store } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workbench = yield* WorkbenchDispatch;
        const workflows = yield* Workflows.Workflows;
        const first = yield* workbench.dispatch({
          dispatchKey: "proj-1/task-1",
          form: resumeForm.fields,
          input,
          snapshot: snapshot(),
        });
        assert.isTrue(first.created);
        const again = yield* workbench.dispatch({
          dispatchKey: "proj-1/task-1",
          form: resumeForm.fields,
          input,
          snapshot: snapshot(),
        });
        assert.isFalse(again.created);
        assert.equal(again.task.taskId, first.task.taskId);
        assert.equal(again.runId, first.runId);
        // The exact pinned versions, never "latest" of either.
        assert.equal(first.task.workflowVersionId, "resume-review@1");
        assert.equal(first.task.executorName, "t3-workbench/task-executor");
        assert.equal(first.task.executorVersion, 1);

        const endedRun = yield* workflows.waitFor(first.runId!, ended);
        assert.equal(endedRun.status, "completed");
        yield* workbench.recover();
        const task = yield* store.get(first.task.taskId);
        assert.equal(task.status, "completed");
        const result = yield* store.result(first.task.taskId);
        assert.equal(result?.resultId, `result/${first.task.taskId}`);
        // The formal text carries the dispatch input, filled into the last step's brief.
        assert.equal(result?.text, `用已定标准初审简历 ${input.resume}。`);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "gates refuse before anything is registered: no team, missing input, unenforceable limits",
  () =>
    Effect.gen(function* () {
      const { boot, store } = yield* harness(limitsUnenforceable);
      yield* boot(
        Effect.gen(function* () {
          const workbench = yield* WorkbenchDispatch;

          const noTeam = yield* Effect.result(
            workbench.dispatch({
              dispatchKey: "k-team",
              form: resumeForm.fields,
              input,
              snapshot: snapshot({ teamId: " " }),
            }),
          );
          assert.isTrue(Result.isFailure(noTeam));
          assert.equal((noTeam as { failure: { reason: string } }).failure.reason, "team");

          const missing = yield* Effect.result(
            workbench.dispatch({
              dispatchKey: "k-input",
              form: resumeForm.fields,
              input: { role: "产品经理" },
              snapshot: snapshot(),
            }),
          );
          assert.equal((missing as { failure: { reason: string } }).failure.reason, "input");

          const limited = yield* Effect.result(
            workbench.dispatch({
              dispatchKey: "k-limit",
              form: resumeForm.fields,
              input,
              snapshot: snapshot({
                hardLimits: [new HardLimit({ kind: "token", value: "100000", stepId: "screen" })],
              }),
            }),
          );
          const limitFailure = limited as {
            failure: { reason: string; stepId?: string };
          };
          assert.equal(limitFailure.failure.reason, "limit");
          assert.equal(limitFailure.failure.stepId, "screen");

          const structured = yield* Effect.result(
            workbench.dispatch({
              dispatchKey: "k-structure",
              form: resumeForm.fields,
              input,
              snapshot: snapshot({
                steps: [
                  new SnapshotStep({
                    id: "a",
                    name: "悬空占位",
                    agentInstanceId: "inst-1",
                    model: "m",
                    brief: "检查 {nowhere}。",
                  }),
                ],
              }),
            }),
          );
          assert.equal((structured as { failure: { reason: string } }).failure.reason, "structure");

          // Nothing was registered, nothing waits to start, and no external run went out.
          assert.isUndefined(yield* store.byKey("k-team"));
          assert.isUndefined(yield* store.byKey("k-input"));
          assert.isUndefined(yield* store.byKey("k-limit"));
          assert.isUndefined(yield* store.byKey("k-structure"));
          assert.isEmpty(yield* store.intents);
          const workflows = yield* Workflows.Workflows;
          assert.isEmpty(
            (yield* workflows.list()).filter(
              (run) => run.workflow === "t3-workbench/task-executor",
            ),
          );
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("two concurrent dispatches on one key are one task and one run", () =>
  Effect.gen(function* () {
    const { boot, store } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workbench = yield* WorkbenchDispatch;
        const workflows = yield* Workflows.Workflows;
        const command = {
          dispatchKey: "proj-1/task-7",
          form: resumeForm.fields,
          input,
          snapshot: snapshot(),
        };
        const [left, right] = yield* Effect.all(
          [workbench.dispatch(command), workbench.dispatch(command)],
          { concurrency: 2 },
        );
        assert.equal(left.task.taskId, right.task.taskId);
        assert.equal(left.runId, right.runId);
        assert.equal([left.created, right.created].filter((created) => created).length, 1);
        const runs = yield* workflows.list();
        assert.lengthOf(
          runs.filter((run) => run.workflow === "t3-workbench/task-executor"),
          1,
        );
        yield* workflows.waitFor(left.runId!, ended);
        const task = yield* store.get(left.task.taskId);
        assert.equal(task.status, "completed");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a committed start survives a restart: recovery takes the outbox to the same run and settles",
  () =>
    Effect.gen(function* () {
      const { boot, store } = yield* harness();
      // The business transaction committed, then the process died before the start went out.
      yield* boot(
        Effect.gen(function* () {
          const { task } = yield* store.register({
            dispatchKey: "proj-1/task-2",
            workflowVersionId: "resume-review@1",
            input,
            snapshot: snapshot(),
          });
          return task.taskId;
        }),
      );

      yield* boot(
        Effect.gen(function* () {
          const workbench = yield* WorkbenchDispatch;
          const workflows = yield* Workflows.Workflows;

          const first = yield* workbench.recover();
          assert.equal(first.launched, 1);
          const launched = yield* store.byKey("proj-1/task-2");
          assert.isDefined(launched?.runId);

          // Recovery again is not a second run.
          yield* workbench.recover();
          const runs = yield* workflows.list();
          const mine = runs.filter((run) => run.workflow === "t3-workbench/task-executor");
          assert.lengthOf(mine, 1);
          assert.equal(mine[0]?.runId, launched?.runId);

          const endedRun = yield* workflows.waitFor(launched!.runId!, ended);
          assert.equal(endedRun.status, "completed");
          // Either this recovery or the run watcher the earlier recovery left behind settles
          // the task; whoever gets there first, exactly one settles it.
          const settled = yield* workbench.recover();
          assert.isAtMost(settled.settled, 1);
          const done = yield* store.get(launched!.taskId);
          assert.equal(done.status, "completed");
          const result = yield* store.result(launched!.taskId);
          assert.isDefined(result);
          // Settling again changes nothing.
          yield* workbench.recover();
          const again = yield* store.result(launched!.taskId);
          assert.equal(again?.savedAt, result?.savedAt);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a committed but unlaunched dispatch retries with the payload it recorded, not a newer one",
  () =>
    Effect.gen(function* () {
      const { boot, store } = yield* harness();
      // The business transaction committed the intent, then the process died before the start.
      yield* boot(
        Effect.gen(function* () {
          const { task } = yield* store.register({
            dispatchKey: "proj-1/task-5",
            workflowVersionId: "resume-review@1",
            input,
            snapshot: snapshot(),
          });
          return task.taskId;
        }),
      );

      yield* boot(
        Effect.gen(function* () {
          const workbench = yield* WorkbenchDispatch;
          const workflows = yield* Workflows.Workflows;

          // The same key comes back, but the caller's newer input must not replace the record.
          const retried = yield* workbench.dispatch({
            dispatchKey: "proj-1/task-5",
            form: resumeForm.fields,
            input: { role: "别的岗位", requirements: "别的要求", resume: "other.pdf" },
            snapshot: snapshot(),
          });
          assert.isFalse(retried.created);
          assert.equal(retried.task.taskId, retried.task.taskId);

          const endedRun = yield* workflows.waitFor(retried.runId!, ended);
          assert.equal(endedRun.status, "completed");
          yield* workbench.recover();
          const result = yield* store.result(retried.task.taskId);
          // The formal text carries the input the task was registered with.
          assert.equal(result?.text, `用已定标准初审简历 ${input.resume}。`);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("structural faults in a snapshot are refused before anything is registered", () =>
  Effect.gen(function* () {
    const { boot, store } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workbench = yield* WorkbenchDispatch;
        const step = (id: string, brief = "b", dependsOn?: string[]) =>
          new SnapshotStep({
            id,
            name: id,
            agentInstanceId: "inst-1",
            model: "m",
            brief,
            dependsOn,
          });

        const cases: Array<[string, ExecutionSnapshot]> = [
          ["empty", snapshot({ steps: [] })],
          ["duplicate", snapshot({ steps: [step("a"), step("a")] })],
          ["dangling", snapshot({ steps: [step("a", "b", ["ghost"])] })],
          ["cycle", snapshot({ steps: [step("a", "b", ["b"]), step("b", "a", ["a"])] })],
          [
            "review",
            snapshot({
              steps: [step("a")],
              review: new SnapshotReview({ title: "复核", stepId: "ghost" }),
            }),
          ],
        ];
        for (const [key, bad] of cases) {
          const refused = yield* Effect.result(
            workbench.dispatch({
              dispatchKey: `k-bad-${key}`,
              form: resumeForm.fields,
              input,
              snapshot: bad,
            }),
          );
          const failure = refused as { failure?: { reason?: string } };
          assert.equal(failure.failure?.reason, "structure", key);
          assert.isUndefined(yield* store.byKey(`k-bad-${key}`), key);
        }
        assert.isEmpty(yield* store.intents);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a downstream step brief reads its upstream's output, and a run settles without another recover",
  () =>
    Effect.gen(function* () {
      const { boot, store } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const workbench = yield* WorkbenchDispatch;
          const workflows = yield* Workflows.Workflows;

          const first = yield* workbench.dispatch({
            dispatchKey: "proj-1/task-6",
            form: resumeForm.fields,
            input,
            snapshot: snapshot({
              steps: [
                new SnapshotStep({
                  id: "criteria",
                  name: "明确岗位审核标准",
                  agentInstanceId: "inst-1",
                  model: "m",
                  brief: "为岗位 {role} 制定审核标准。",
                }),
                new SnapshotStep({
                  id: "screen",
                  name: "初审简历",
                  agentInstanceId: "inst-1",
                  model: "m",
                  brief: "按上游标准初审简历 {resume}，标准原文：{criteria}。",
                  dependsOn: ["criteria"],
                }),
              ],
            }),
          });
          const endedRun = yield* workflows.waitFor(first.runId!, ended);
          assert.equal(endedRun.status, "completed");

          // The settle watcher survives the dispatch call: no second recover is needed.
          const task = yield* store.get(first.task.taskId);
          assert.equal(task.status, "completed");
          const result = yield* store.result(first.task.taskId);
          // The downstream brief saw the upstream step's actual output, not a placeholder.
          assert.include(result?.text ?? "", "为岗位 产品经理 制定审核标准。");
          assert.notInclude(result?.text ?? "", "{criteria}");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a review gate holds delivery until approval and a return reruns before final approval",
  () =>
    Effect.gen(function* () {
      const { boot, store } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const workbench = yield* WorkbenchDispatch;
          const workflows = yield* Workflows.Workflows;

          const waitName = "review/screen";
          const first = yield* workbench.dispatch({
            dispatchKey: "proj-1/task-3",
            form: resumeForm.fields,
            input,
            snapshot: snapshot({
              review: new SnapshotReview({ title: "复核初审建议", stepId: "screen" }),
            }),
          });
          const held = yield* workflows.waitFor(first.runId!, (run) => run.detail === waitName);
          assert.equal(held.status, "waiting");

          // One answer per question: a second is refused, not kept for later.
          yield* workflows.answer(
            first.runId!,
            waitName,
            { choice: "approve" },
            {
              label: "HR 总督",
            },
          );
          // A second answer wakes nothing and adds nothing; the run still completes once.
          yield* Effect.ignore(
            workflows.answer(first.runId!, waitName, { choice: "approve" }, { label: "HR 总督" }),
          );
          const approved = yield* workflows.waitFor(first.runId!, ended);
          assert.equal(approved.status, "completed");
          yield* workbench.recover();
          assert.equal((yield* store.get(first.task.taskId)).status, "completed");

          const second = yield* workbench.dispatch({
            dispatchKey: "proj-1/task-4",
            form: resumeForm.fields,
            input,
            snapshot: snapshot({
              review: new SnapshotReview({ title: "复核初审建议", stepId: "screen" }),
            }),
          });
          yield* workflows.waitFor(second.runId!, (run) => run.detail === waitName);
          yield* workflows.answer(
            second.runId!,
            waitName,
            { choice: "return", reason: "漏了实习项" },
            {
              label: "HR 总督",
            },
          );
          const nextReview = `${waitName}/attempt/2`;
          const returned = yield* workflows.waitFor(
            second.runId!,
            (run) => run.detail === nextReview || ended(run),
          );
          assert.equal(returned.status, "waiting");
          assert.isNull(returned.result);
          yield* workbench.recover();
          assert.equal((yield* store.get(second.task.taskId)).status, "launched");
          assert.isUndefined(yield* store.result(second.task.taskId));
          const history = (yield* workflows.get(second.runId!)).steps.find(
            (step) => step.name === waitName,
          )!;
          assert.include(JSON.stringify(history.result), "漏了实习项");
          assert.include(JSON.stringify(history.result), "HR 总督");
          yield* workflows.answer(
            second.runId!,
            nextReview,
            { choice: "approve" },
            { label: "HR 总督" },
          );
          assert.equal((yield* workflows.waitFor(second.runId!, ended)).status, "completed");
          yield* workbench.recover();
          assert.equal((yield* store.get(second.task.taskId)).status, "completed");
          assert.isDefined(yield* store.result(second.task.taskId));
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a snapshot whose steps do not order is refused by the layer check", () =>
  Effect.sync(() => {
    const cycled = [
      new SnapshotStep({
        id: "a",
        name: "A",
        agentInstanceId: "i",
        model: "m",
        brief: "b",
        dependsOn: ["b"],
      }),
      new SnapshotStep({
        id: "b",
        name: "B",
        agentInstanceId: "i",
        model: "m",
        brief: "a",
        dependsOn: ["a"],
      }),
    ];
    assert.typeOf(layersOf(cycled), "string");
    assert.typeOf(
      layersOf([
        new SnapshotStep({
          id: "a",
          name: "A",
          agentInstanceId: "i",
          model: "m",
          brief: "b",
          dependsOn: ["ghost"],
        }),
      ]),
      "string",
    );
  }),
);
