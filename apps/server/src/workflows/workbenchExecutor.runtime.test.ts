import { SnapshotReview, SnapshotStep, HardLimit } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type * as Schema from "effect/Schema";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import { ExecutionSnapshot } from "../workbench/WorkbenchSchema.ts";
import * as DispatchStore from "../workbench/WorkbenchDispatchStore.ts";
import * as Availability from "../workbench/workbenchProviderAvailability.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { layerKeyValues } from "./stepServices.ts";
import { WorkflowAgentError, WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import * as Workflows from "./Workflows.ts";
import {
  ExecutorPayload,
  workbenchExecutor,
  authorizeWorkbenchStart,
  guardWorkbenchStarts,
  guardWorkbenchAgents,
  makeWorkbenchExecutor,
} from "./workbenchExecutor.ts";
import * as RuntimeReviews from "../workbench/WorkbenchRuntimeReviews.ts";
import { createWorkbenchReviewService } from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import { createWorkbenchReviewMemoryStore } from "../../../../packages/workbench-core/src/tasks/workbenchReviewMemoryStore.ts";
import { WorkbenchFiles, WorkbenchFilesError } from "../workbench/files/WorkbenchFiles.ts";

const snapshot = (overrides: Partial<ExecutionSnapshot> = {}) =>
  new ExecutionSnapshot({
    workflowVersionId: "business@1",
    teamId: "team-1",
    projectId: "project-1",
    steps: [
      {
        id: "draft",
        name: "Draft",
        agentInstanceId: "local",
        model: "test-model",
        brief: "Write {topic}",
      },
    ],
    ...overrides,
  });

const setup = (
  trusted = false,
  guardEntry = true,
  checkStep?: (step: SnapshotStep) => Effect.Effect<void, WorkflowAgentError>,
  reviews?: RuntimeReviews.WorkbenchRuntimeReviews["Service"],
  output?: Schema.Json,
  fileLayer?: Layer.Layer<WorkbenchFiles>,
  agentOverrides?: Partial<WorkflowAgents["Service"]>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "workbench-runtime-" });
    const database = NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") });
    yield* Effect.provide(
      Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
        Effect.andThen(WorkflowRunTagsMigration),
        Effect.andThen(WorkflowMailSenderMigration),
        Effect.andThen(WorkflowPoolsMigration),
      ),
      database,
    );
    const starts: Array<Parameters<WorkflowAgents["Service"]["start"]>[0]> = [];
    const agents = WorkflowAgents.of({
      start: (request) =>
        Effect.sync(() => {
          starts.push(request);
          return { threadId: request.key, turnId: request.key };
        }),
      result: (turn) =>
        Effect.sync(() => {
          const reply = starts.find((request) => request.key === turn.turnId)!.prompt;
          return { ending: "completed" as const, detail: "", reply, output: output ?? reply };
        }),
      interrupt: () => Effect.succeed("ended"),
      ...agentOverrides,
    });
    const store = Context.get(
      yield* Layer.build(
        DispatchStore.layer.pipe(
          Layer.provide(layerKeyValues),
          Layer.provide(database),
          Layer.provide(SecureRandom.layerWebCrypto),
        ),
      ),
      DispatchStore.WorkbenchDispatchStore,
    );
    const authorize = authorizeWorkbenchStart(store);
    const base = WorkflowEngine.layer([
      trusted || reviews !== undefined
        ? makeWorkbenchExecutor(trusted ? authorize : undefined, reviews)
        : workbenchExecutor,
    ]).pipe(
      Layer.provide(database),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(
        Layer.succeed(
          WorkflowAgents,
          checkStep === undefined ? agents : guardWorkbenchAgents(agents, checkStep),
        ),
      ),
    );
    const fileReady = fileLayer === undefined ? base : base.pipe(Layer.provide(fileLayer));
    const engine =
      trusted && guardEntry
        ? Layer.effect(
            Workflows.Workflows,
            Effect.map(Workflows.Workflows, (service) => guardWorkbenchStarts(service, authorize)),
          ).pipe(Layer.provide(fileReady))
        : fileReady;
    const boot = <A, E>(use: Effect.Effect<A, E, Workflows.Workflows>) =>
      Effect.raceFirst(
        Effect.scoped(Effect.provide(use, engine)),
        Effect.forever(TestClock.adjust("1 second")),
      );
    return { starts, boot, store };
  });

const waitForQuestions = (
  workflows: Workflows.Workflows["Service"],
  names: ReadonlyArray<string>,
) =>
  Workflows.wholeLists(workflows.watch).pipe(
    Stream.filter((state) =>
      names.every((name) => state.questions.some((question) => question.name === name)),
    ),
    Stream.runHead,
  );

it.effect(
  "rework stops pinned in-flight turns before replacement and retries interruption after restart",
  () =>
    Effect.gen(function* () {
      const publishing = yield* Deferred.make<void>();
      const independent = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const interruptAcknowledged = yield* Deferred.make<void>();
      const confirmingStop = yield* Deferred.make<void>();
      const replacementStarted = yield* Deferred.make<void>();
      const finishIndependent = yield* Deferred.make<void>();
      const interrupts: Array<Parameters<WorkflowAgents["Service"]["interrupt"]>[0]> = [];
      let refuseStop = true;
      let acknowledged = false;
      const { starts, boot } = yield* setup(
        false,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          start: (request) =>
            Effect.gen(function* () {
              starts.push(request);
              if (request.origin.step.endsWith("/attempt/2"))
                yield* Deferred.succeed(replacementStarted, undefined);
              return { threadId: request.key, turnId: request.key };
            }),
          result: (turn) =>
            Effect.gen(function* () {
              if (turn.turnId.includes("/step/publish/0")) {
                yield* Deferred.succeed(publishing, undefined);
                if (acknowledged) yield* Deferred.succeed(confirmingStop, undefined);
                yield* Deferred.await(stopped);
                return { ending: "stopped" as const, detail: "Returned for rework", reply: "" };
              }
              if (turn.turnId.includes("/step/independent/0")) {
                yield* Deferred.succeed(independent, undefined);
                yield* Deferred.await(finishIndependent);
              }
              return { ending: "completed" as const, detail: "", reply: "done", output: "done" };
            }),
          interrupt: (turn) =>
            Effect.gen(function* () {
              interrupts.push(turn);
              if (refuseStop)
                return yield* new WorkflowAgentError({ reason: "Provider stop unavailable" });
              acknowledged = true;
              yield* Deferred.succeed(interruptAcknowledged, undefined);
              return "stopped" as const;
            }),
        },
      );
      const runId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const execution = (id: string, dependsOn: Array<string> = []) => ({
            id,
            name: id,
            brief: id,
            dependsOn,
            agentInstanceId: "local",
            model: "test-model",
          });
          const started = yield* workflows.start(
            workbenchExecutor.name,
            new ExecutorPayload({
              snapshot: snapshot({
                steps: [
                  execution("draft"),
                  execution("publish", ["draft"]),
                  execution("independent"),
                ],
                reviews: [
                  new SnapshotReview({
                    id: "editorial",
                    title: "Editorial",
                    stepId: "draft",
                    dependsOn: ["draft"],
                  }),
                ],
              }),
              input: {},
            }),
            { idempotencyKey: "in-flight-return" },
          );
          yield* Deferred.await(publishing);
          yield* Deferred.await(independent);
          yield* waitForQuestions(workflows, ["review/editorial"]);
          yield* workflows.answer(started.runId, "review/editorial", {
            choice: "return:draft",
            reason: "Fix source",
          });
          const state = yield* workflows.waitFor(
            started.runId,
            (run) =>
              run.status === "paused" ||
              run.endedAt !== null ||
              starts.some((entry) => entry.origin.step === "step/draft/attempt/2"),
          );
          assert.equal(state.status, "paused");
          assert.equal(
            starts.some((entry) => entry.origin.step.endsWith("/attempt/2")),
            false,
          );
          assert.equal(interrupts.length, 1);
          const original = starts.find((entry) => entry.origin.step === "step/publish")!;
          assert.deepStrictEqual(interrupts[0], { threadId: original.key, turnId: original.key });
          return started.runId;
        }),
      );
      refuseStop = false;
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.resume(runId);
          yield* Deferred.await(interruptAcknowledged);
          yield* Effect.raceFirst(
            Deferred.await(confirmingStop),
            Effect.andThen(
              Deferred.await(replacementStarted),
              Effect.sync(() => assert.fail("Replacement started before the pinned turn ended")),
            ),
          );
          assert.equal(
            starts.some((entry) => entry.origin.step.endsWith("/attempt/2")),
            false,
          );
          yield* Deferred.succeed(stopped, undefined);
          yield* waitForQuestions(workflows, ["review/editorial/attempt/2"]);
          assert.equal(interrupts.length, 2);
          assert.deepStrictEqual(interrupts[1], interrupts[0]);
          assert.equal(
            starts.filter((entry) => entry.origin.step === "step/independent").length,
            1,
          );
          assert.equal(
            starts.filter((entry) => entry.origin.step === "step/publish/attempt/2").length,
            1,
          );
          yield* Deferred.succeed(finishIndependent, undefined);
          yield* workflows.answer(runId, "review/editorial/attempt/2", { choice: "approve" });
          assert.equal(
            (yield* workflows.waitFor(runId, (run) => run.endedAt !== null)).status,
            "completed",
          );
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("mid-graph review approvals unlock only their own ready descendants", () =>
  Effect.gen(function* () {
    const { starts, boot } = yield* setup();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const execution = (id: string, dependsOn: Array<string> = []) => ({
          id,
          name: id,
          agentInstanceId: "local",
          model: "test-model",
          brief: id,
          dependsOn,
        });
        const started = yield* workflows.start(
          workbenchExecutor.name,
          new ExecutorPayload({
            snapshot: snapshot({
              steps: [
                execution("draft"),
                execution("legalText"),
                execution("publish", ["editorial"]),
                execution("archive", ["legal"]),
              ],
              reviews: [
                new SnapshotReview({
                  id: "editorial",
                  title: "Editorial",
                  stepId: "draft",
                  dependsOn: ["draft"],
                }),
                new SnapshotReview({
                  id: "legal",
                  title: "Legal",
                  stepId: "legalText",
                  dependsOn: ["legalText"],
                }),
              ],
            }),
            input: {},
          }),
          { idempotencyKey: "review-dag" },
        );
        yield* waitForQuestions(workflows, ["review/editorial", "review/legal"]);
        assert.equal(starts.length, 2);
        yield* workflows.answer(started.runId, "review/editorial", { choice: "approve" });
        yield* workflows.waitFor(
          started.runId,
          (run) =>
            starts.some((entry) => entry.origin.step === "step/publish") || run.endedAt !== null,
        );
        assert.equal(starts.filter((entry) => entry.origin.step === "step/publish").length, 1);
        assert.equal(starts.filter((entry) => entry.origin.step === "step/archive").length, 0);
        yield* workflows.answer(started.runId, "review/legal", { choice: "approve" });
        assert.equal(
          (yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null)).status,
          "completed",
        );
        assert.equal(starts.length, 4);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "return invalidates concurrent downstream reviews without rerunning unrelated branches",
  () =>
    Effect.gen(function* () {
      const reviews = RuntimeReviews.make(
        createWorkbenchReviewService({ store: createWorkbenchReviewMemoryStore() }),
        Effect.succeed([]),
      );
      const { starts, boot } = yield* setup(false, true, undefined, reviews);
      const runId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const started = yield* workflows.start(
            workbenchExecutor.name,
            new ExecutorPayload({
              snapshot: snapshot({
                steps: [
                  new SnapshotStep({
                    id: "draft",
                    name: "Draft",
                    agentInstanceId: "local",
                    model: "test-model",
                    brief: "Draft",
                  }),
                  new SnapshotStep({
                    id: "independent",
                    name: "Independent",
                    agentInstanceId: "local",
                    model: "test-model",
                    brief: "Independent",
                  }),
                ],
                reviews: [
                  new SnapshotReview({
                    id: "editorial",
                    title: "Editorial",
                    stepId: "draft",
                    dependsOn: ["draft"],
                    reviewerId: "editor",
                    ownerNodeId: "owner",
                  }),
                  new SnapshotReview({
                    id: "legal",
                    title: "Legal",
                    stepId: "draft",
                    dependsOn: ["draft"],
                    reviewerId: "lawyer",
                    ownerNodeId: "owner",
                  }),
                  new SnapshotReview({
                    id: "clearance",
                    title: "Clearance",
                    stepId: "independent",
                    dependsOn: ["independent"],
                    reviewerId: "person",
                    ownerNodeId: "owner",
                  }),
                ],
              }),
              input: {},
              materials: {
                taskId: "task-dag",
                projectId: "project-1",
                ownerId: "actor",
                materialIds: [],
              },
            }),
            { idempotencyKey: "review-invalidation" },
          );
          yield* waitForQuestions(workflows, [
            "review/editorial",
            "review/legal",
            "review/clearance",
          ]);
          yield* Effect.sync(() =>
            reviews.service.decideReview(
              { taskId: "task-dag", stepId: "clearance", attempt: 1, decision: "approve" },
              { actorId: "person" },
            ),
          );
          yield* workflows.answer(started.runId, "review/clearance", { choice: "approve" });
          yield* Effect.sync(() =>
            reviews.service.decideReview(
              {
                taskId: "task-dag",
                stepId: "editorial",
                attempt: 1,
                decision: "return",
                returnToStepId: "draft",
                reason: "Correct source",
              },
              { actorId: "editor" },
            ),
          );
          yield* workflows.answer(started.runId, "review/legal", { choice: "rework" });
          yield* workflows.answer(started.runId, "review/editorial", {
            choice: "return:draft",
            reason: "Correct source",
          });
          yield* waitForQuestions(workflows, [
            "review/editorial/attempt/2",
            "review/legal/attempt/2",
          ]);
          assert.equal(
            starts.filter((entry) => entry.origin.step === "step/independent").length,
            1,
          );
          assert.equal(
            starts.filter((entry) => entry.origin.step.startsWith("step/draft")).length,
            2,
          );
          return started.runId;
        }),
      );
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* waitForQuestions(workflows, [
            "review/editorial/attempt/2",
            "review/legal/attempt/2",
          ]);
          for (const stepId of ["editorial", "legal"]) {
            yield* Effect.sync(() =>
              reviews.service.decideReview(
                {
                  taskId: "task-dag",
                  stepId,
                  attempt: 2,
                  decision: "approve",
                },
                { actorId: stepId === "editorial" ? "editor" : "lawyer" },
              ),
            );
            yield* workflows.answer(runId, `review/${stepId}/attempt/2`, { choice: "approve" });
          }
          assert.equal(
            (yield* workflows.waitFor(runId, (run) => run.endedAt !== null)).status,
            "completed",
          );
          assert.equal(starts.length, 3);
          assert.equal(
            reviews.service
              .getTask("task-dag")!
              .reviews.find((entry) => entry.stepId === "clearance")!.status,
            "approved",
          );
          assert.isFalse(
            (yield* workflows.questions).some((question) =>
              question.name.startsWith("review/clearance"),
            ),
          );
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "root intake and chained joined reviews gate execution without an implicit terminal barrier",
  () =>
    Effect.gen(function* () {
      const reviews = RuntimeReviews.make(
        createWorkbenchReviewService({ store: createWorkbenchReviewMemoryStore() }),
        Effect.succeed([]),
      );
      const { starts, boot } = yield* setup(false, true, undefined, reviews);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const started = yield* workflows.start(
            workbenchExecutor.name,
            new ExecutorPayload({
              snapshot: snapshot({
                steps: [
                  new SnapshotStep({
                    id: "draft",
                    name: "Draft",
                    agentInstanceId: "local",
                    model: "test-model",
                    brief: "Write {topic}",
                    dependsOn: ["intake"],
                  }),
                ],
                reviews: [
                  new SnapshotReview({
                    id: "intake",
                    title: "Intake",
                    stepId: "intake",
                    dependsOn: [],
                    reviewerId: "person",
                    ownerNodeId: "owner",
                  }),
                  new SnapshotReview({
                    id: "first",
                    title: "First",
                    stepId: "draft",
                    dependsOn: ["draft"],
                    reviewerId: "person",
                    ownerNodeId: "owner",
                  }),
                  new SnapshotReview({
                    id: "joined",
                    title: "Joined",
                    stepId: "draft",
                    dependsOn: ["first", "draft"],
                    reviewerId: "person",
                    ownerNodeId: "owner",
                  }),
                ],
              }),
              input: { topic: "report" },
              materials: {
                taskId: "task-intake",
                projectId: "project-1",
                ownerId: "actor",
                materialIds: [],
              },
            }),
            { idempotencyKey: "review-intake" },
          );
          yield* waitForQuestions(workflows, ["review/intake"]);
          assert.equal(starts.length, 0);
          const intake = (yield* workflows.questions).find(
            (question) => question.name === "review/intake",
          )!;
          assert.include(JSON.stringify(intake.request), '"topic":"report"');
          assert.deepStrictEqual(
            reviews.service.getTask("task-intake")!.reviews.map((entry) => entry.stepId),
            ["intake"],
          );
          for (const stepId of ["intake", "first", "joined"]) {
            yield* waitForQuestions(workflows, [`review/${stepId}`]);
            yield* Effect.sync(() =>
              reviews.service.decideReview(
                { taskId: "task-intake", stepId, attempt: 1, decision: "approve" },
                { actorId: "person" },
              ),
            );
            yield* workflows.answer(started.runId, `review/${stepId}`, { choice: "approve" });
          }
          assert.equal(
            (yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null)).status,
            "completed",
          );
          assert.equal(starts.length, 1);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a review-only decision recorded before its runtime question opens delivers reviewed input",
  () =>
    Effect.gen(function* () {
      const checked = yield* Deferred.make<void>();
      const open = yield* Deferred.make<void>();
      const reviews = RuntimeReviews.make(
        createWorkbenchReviewService({ store: createWorkbenchReviewMemoryStore() }),
        Effect.succeed([]),
      );
      const { starts, boot } = yield* setup(false, true, undefined, {
        ...reviews,
        ensure: (...args) =>
          reviews.ensure(...args).pipe(
            Effect.tap(() => Deferred.succeed(checked, undefined)),
            Effect.tap(() => Deferred.await(open)),
          ),
      });
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const started = yield* workflows.start(
            workbenchExecutor.name,
            new ExecutorPayload({
              snapshot: snapshot({
                steps: [],
                reviews: [
                  new SnapshotReview({
                    id: "intake",
                    title: "Intake",
                    stepId: "intake",
                    dependsOn: [],
                    reviewerId: "owner",
                    ownerNodeId: "node",
                  }),
                ],
              }),
              input: { request: "Approve this submitted report" },
              materials: {
                taskId: "review-only",
                projectId: "project-1",
                ownerId: "submitter",
                materialIds: [],
              },
            }),
            { idempotencyKey: "review-only" },
          );
          yield* Deferred.await(checked);
          assert.equal(starts.length, 0);
          yield* Effect.sync(() =>
            reviews.service.decideReview(
              { taskId: "review-only", stepId: "intake", attempt: 1, decision: "approve" },
              { actorId: "actual-deputy" },
            ),
          );
          yield* workflows.signal(
            { runId: started.runId, wait: "review/intake" },
            { choice: "approve" },
            { id: "early-decision", answeredBy: "forged-label" },
          );
          yield* Deferred.succeed(open, undefined);
          const ended = yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null);
          assert.equal(ended.status, "completed");
          assert.include(JSON.stringify(ended.result), "Approve this submitted report");
          assert.include(JSON.stringify(ended.result), "actual-deputy");
          assert.notInclude(JSON.stringify(ended.result), "forged-label");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["Report", ""])(
  "structured delivery validates task-scoped file names with text %j",
  (text) =>
    Effect.gen(function* () {
      const materialId = "wbmat-11111111-1111-4111-8111-111111111111";
      const reads: Array<Parameters<WorkbenchFiles["Service"]["read"]>[0]> = [];
      const files = Layer.mock(WorkbenchFiles)({
        maxUploadBytes: 1024,
        capture: () => Effect.void,
        read: (request) =>
          Effect.sync(() => {
            reads.push(request);
            return {
              materialId,
              scope: { kind: "project" as const, projectId: "project-1" },
              name: "verified.txt",
              mimeType: "text/plain",
              sizeBytes: 6,
              digest: "digest",
              stagedAt: "2026-11-29T00:00:00Z",
              absolutePath: "/tmp/verified.txt",
              bytes: new Uint8Array(6),
            };
          }),
      });
      const { boot } = yield* setup(
        false,
        true,
        undefined,
        undefined,
        { text, files: [{ materialId, name: "forged.txt" }] },
        files,
      );
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const started = yield* workflows.start(
            workbenchExecutor.name,
            new ExecutorPayload({
              snapshot: snapshot(),
              input: { topic: "report" },
              materials: {
                taskId: "task",
                projectId: "project-1",
                ownerId: "actor",
                materialIds: [],
              },
            }),
            { idempotencyKey: "structured" },
          );
          const ended = yield* workflows.waitFor(
            started.runId,
            (run) => run.endedAt !== null || run.status === "paused",
          );
          assert.equal(ended.status, "completed");
          assert.deepStrictEqual(ended.result, {
            summary: text || "verified.txt",
            text,
            files: [{ materialId, name: "verified.txt" }],
          });
          assert.deepStrictEqual(reads, [
            {
              projectId: "project-1",
              taskId: "task",
              materialId,
              actor: { kind: "workbench-admin", userId: "actor" },
            },
          ]);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "staged output files are captured before reviews and preserve historical attempts across restart",
  () =>
    Effect.gen(function* () {
      const first = "wbmat-11111111-1111-4111-8111-111111111111";
      const second = "wbmat-22222222-2222-4222-8222-222222222222";
      const pinned = new Set<string>();
      const completedWithFiles = yield* Deferred.make<boolean>();
      const captures: Array<Parameters<WorkbenchFiles["Service"]["capture"]>[0]> = [];
      const reviews = RuntimeReviews.make(
        createWorkbenchReviewService({ store: createWorkbenchReviewMemoryStore() }),
        Effect.succeed([]),
      );
      const bridge = {
        ...reviews,
        complete: (taskId: string, stepId: string, attempt: number) =>
          Effect.andThen(
            Deferred.succeed(completedWithFiles, pinned.has(attempt === 1 ? first : second)),
            Effect.andThen(
              Effect.sync(() => assert.equal(pinned.has(attempt === 1 ? first : second), true)),
              reviews.complete(taskId, stepId, attempt),
            ),
          ),
      };
      const files = Layer.mock(WorkbenchFiles)({
        maxUploadBytes: 1024,
        read: (request) =>
          Effect.gen(function* () {
            if (request.taskId !== undefined && !pinned.has(request.materialId))
              return yield* new WorkbenchFilesError({ code: "not_found", message: "Not captured" });
            return {
              materialId: request.materialId,
              scope: { kind: "project" as const, projectId: "project-1" },
              name: "verified.txt",
              mimeType: "text/plain",
              sizeBytes: 6,
              digest: "digest",
              stagedAt: "2026-11-29T00:00:00Z",
              absolutePath: "/tmp/verified.txt",
              bytes: new Uint8Array(6),
            };
          }),
        capture: (request) =>
          Effect.sync(() => {
            captures.push(request);
            for (const materialId of request.materialIds) pinned.add(materialId);
          }),
      });
      const { starts, boot } = yield* setup(false, true, undefined, bridge, undefined, files, {
        result: (turn) =>
          Effect.succeed({
            ending: "completed",
            detail: "",
            reply: "Report",
            output: {
              text: "Report",
              files: [{ materialId: turn.turnId.includes("/attempt/2/") ? second : first }],
            },
          }),
      });
      const runId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const started = yield* workflows.start(
            workbenchExecutor.name,
            new ExecutorPayload({
              snapshot: snapshot({
                review: new SnapshotReview({
                  title: "Approve",
                  stepId: "draft",
                  reviewerId: "reviewer",
                  ownerNodeId: "owner",
                }),
              }),
              input: { topic: "Report" },
              materials: {
                taskId: "file-review",
                projectId: "project-1",
                ownerId: "actor",
                materialIds: [],
              },
            }),
            { idempotencyKey: "file-review" },
          );
          const capturedBeforeComplete = yield* Effect.raceFirst(
            Deferred.await(completedWithFiles),
            workflows
              .waitFor(started.runId, (run) => run.status === "paused" || run.endedAt !== null)
              .pipe(Effect.map((run) => assert.fail(run.detail ?? run.status))),
          );
          assert.equal(capturedBeforeComplete, true);
          yield* waitForQuestions(workflows, ["review/draft"]);
          assert.deepStrictEqual([...pinned], [first]);
          yield* Effect.sync(() =>
            reviews.service.decideReview(
              {
                taskId: "file-review",
                stepId: "review/draft",
                attempt: 1,
                decision: "return",
                returnToStepId: "draft",
                reason: "Update file",
              },
              { actorId: "reviewer" },
            ),
          );
          yield* workflows.answer(started.runId, "review/draft", {
            choice: "return:draft",
            reason: "Update file",
          });
          yield* waitForQuestions(workflows, ["review/draft/attempt/2"]);
          assert.deepStrictEqual([...pinned], [first, second]);
          return started.runId;
        }),
      );
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* waitForQuestions(workflows, ["review/draft/attempt/2"]);
          yield* Effect.sync(() =>
            reviews.service.decideReview(
              { taskId: "file-review", stepId: "review/draft", attempt: 2, decision: "approve" },
              { actorId: "reviewer" },
            ),
          );
          yield* workflows.answer(runId, "review/draft/attempt/2", { choice: "approve" });
          const ended = yield* workflows.waitFor(runId, (run) => run.endedAt !== null);
          assert.equal(ended.status, "completed");
          assert.deepStrictEqual(ended.result, {
            summary: "Report",
            text: "Report",
            files: [{ materialId: second, name: "verified.txt" }],
          });
          assert.deepStrictEqual([...pinned], [first, second]);
          assert.equal(starts.length, 2);
          assert.ok(captures.length >= 2);
          for (const capture of captures) {
            assert.equal(capture.taskId, "file-review");
            assert.equal(capture.projectId, "project-1");
            assert.deepStrictEqual(capture.actor, { kind: "workbench-admin", userId: "actor" });
          }
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["", " \n\t "])("empty final output %j cannot complete delivery", (output) =>
  Effect.gen(function* () {
    const { boot } = yield* setup(false, true, undefined, undefined, output);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const started = yield* workflows.start(
          workbenchExecutor.name,
          new ExecutorPayload({ snapshot: snapshot(), input: { topic: "Report" } }),
          { idempotencyKey: "empty-output" },
        );
        const ended = yield* workflows.waitFor(
          started.runId,
          (run) => run.endedAt !== null || run.status === "paused",
        );
        assert.equal(ended.status, "stopped");
        assert.isNull(ended.result);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("structured delivery fails closed on inaccessible file references", () =>
  Effect.gen(function* () {
    const files = Layer.mock(WorkbenchFiles)({
      maxUploadBytes: 1024,
      read: () => Effect.fail(new WorkbenchFilesError({ code: "not_found", message: "Not owned" })),
    });
    const { boot } = yield* setup(
      false,
      true,
      undefined,
      undefined,
      { text: "Report", files: [{ materialId: "wbmat-11111111-1111-4111-8111-111111111111" }] },
      files,
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const started = yield* workflows.start(
          workbenchExecutor.name,
          new ExecutorPayload({
            snapshot: snapshot(),
            input: { topic: "report" },
            materials: {
              taskId: "task",
              projectId: "project-1",
              ownerId: "actor",
              materialIds: [],
            },
          }),
          { idempotencyKey: "unowned-output" },
        );
        const ended = yield* workflows.waitFor(
          started.runId,
          (run) => run.endedAt !== null || run.status === "paused",
        );
        assert.equal(ended.status, "stopped");
        assert.isNull(ended.result);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "generic answers cannot approve a trusted review without a durable business decision",
  () =>
    Effect.gen(function* () {
      const reviews = RuntimeReviews.make(
        createWorkbenchReviewService({ store: createWorkbenchReviewMemoryStore() }),
        Effect.succeed([]),
      );
      const finishDraft = yield* Deferred.make<void>();
      const { starts, boot, store } = yield* setup(
        true,
        true,
        undefined,
        reviews,
        undefined,
        undefined,
        {
          result: () =>
            Deferred.await(finishDraft).pipe(
              Effect.as({
                ending: "completed" as const,
                detail: "",
                reply: "Draft",
                output: "Draft",
              }),
            ),
        },
      );
      const pinned = snapshot({
        review: new SnapshotReview({
          title: "Review",
          stepId: "draft",
          reviewerId: "person",
          ownerNodeId: "owner",
        }),
      });
      const { task } = yield* store.register({
        dispatchKey: "business-review",
        workflowVersionId: pinned.workflowVersionId,
        snapshot: pinned,
        input: { topic: "report" },
        submittedBy: "actor",
      });
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const started = yield* workflows.start(
            workbenchExecutor.name,
            new ExecutorPayload({
              snapshot: pinned,
              input: task.input,
              materials: {
                taskId: task.taskId,
                projectId: pinned.projectId,
                ownerId: "actor",
                materialIds: [],
              },
            }),
            { idempotencyKey: task.dispatchKey },
          );
          const answer = { choice: "approve" };
          yield* workflows.signal({ runId: started.runId, wait: "review/draft" }, answer, {
            id: "early-fixture-signal",
          });
          yield* Deferred.succeed(finishDraft, undefined);
          yield* workflows.waitFor(
            started.runId,
            (run) => run.detail === "review/draft" || run.endedAt !== null,
          );
          const attempted = yield* Effect.all(
            [
              Effect.result(
                workflows.answer(started.runId, "review/draft", answer, { label: "person" }),
              ),
              Effect.result(
                workflows.signal({ runId: started.runId, wait: "review/draft" }, answer, {
                  id: "fixture-signal",
                }),
              ),
              Effect.result(workflows.withdraw(started.runId, "review/draft", { by: "person" })),
            ],
            { concurrency: "unbounded" },
          );
          for (const result of attempted) assert.equal(result._tag, "Failure");
          assert.equal((yield* workflows.get(started.runId)).run.status, "waiting");
          assert.isTrue(
            (yield* workflows.questions).some((question) => question.runId === started.runId),
          );
          reviews.service.decideReview(
            { taskId: task.taskId, stepId: "review/draft", attempt: 1, decision: "approve" },
            { actorId: "person" },
          );
          yield* workflows.answer(started.runId, "review/draft", answer);
          const ended = yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null);
          assert.equal(ended.status, "completed");
          assert.equal(starts.length, 1);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "trusted rework follows durable decisions across restart rather than forged generic choices",
  () =>
    Effect.gen(function* () {
      const reviews = RuntimeReviews.make(
        createWorkbenchReviewService({ store: createWorkbenchReviewMemoryStore() }),
        Effect.succeed([]),
      );
      const { starts, boot, store } = yield* setup(true, true, undefined, reviews);
      const pinned = snapshot({
        review: new SnapshotReview({
          title: "Review",
          stepId: "draft",
          reviewerId: "person",
          ownerNodeId: "owner",
        }),
      });
      const { task } = yield* store.register({
        dispatchKey: "durable-rework",
        workflowVersionId: pinned.workflowVersionId,
        snapshot: pinned,
        input: { topic: "report" },
        submittedBy: "actor",
      });
      const runId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const started = yield* workflows.start(
            workbenchExecutor.name,
            new ExecutorPayload({
              snapshot: pinned,
              input: task.input,
              materials: {
                taskId: task.taskId,
                projectId: pinned.projectId,
                ownerId: "actor",
                materialIds: [],
              },
            }),
            { idempotencyKey: task.dispatchKey },
          );
          yield* workflows.waitFor(started.runId, (run) => run.detail === "review/draft");
          yield* Effect.sync(() =>
            reviews.service.decideReview(
              {
                taskId: task.taskId,
                stepId: "review/draft",
                attempt: 1,
                decision: "return",
                returnToStepId: "draft",
                reason: "Durable reason",
              },
              { actorId: "deputy" },
            ),
          );
          yield* Effect.all(
            [
              workflows.answer(
                started.runId,
                "review/draft",
                { choice: "approve" },
                { label: "forged" },
              ),
              workflows.answer(started.runId, "review/draft", {
                choice: "return:draft",
                reason: "Durable reason",
              }),
            ],
            { concurrency: "unbounded" },
          );
          const reworked = yield* workflows.waitFor(
            started.runId,
            (run) =>
              run.detail === "review/draft/attempt/2" ||
              run.endedAt !== null ||
              run.status === "paused",
          );
          assert.equal(reworked.status, "waiting");
          assert.equal(starts.length, 2);
          assert.include(starts[1]!.prompt, "Durable reason");
          const first = (yield* workflows.get(started.runId)).steps.find(
            (entry) => entry.name === "review/draft",
          );
          assert.include(JSON.stringify(first?.result), '"answeredBy":"deputy"');
          assert.include(JSON.stringify(first?.result), '"choice":"return:draft"');
          return started.runId;
        }),
      );
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const restored = yield* workflows.waitFor(
            runId,
            (run) =>
              run.detail === "review/draft/attempt/2" ||
              run.endedAt !== null ||
              run.status === "paused",
          );
          assert.equal(restored.status, "waiting");
          assert.equal(starts.length, 2);
          yield* workflows.answer(runId, "review/draft", { choice: "approve" });
          const outdated = yield* workflows
            .answer(runId, "review/draft/attempt/2", { choice: "approve" })
            .pipe(Effect.result);
          assert.equal(outdated._tag, "Failure");
          assert.equal((yield* workflows.get(runId)).run.detail, "review/draft/attempt/2");
          yield* Effect.sync(() =>
            reviews.service.decideReview(
              { taskId: task.taskId, stepId: "review/draft", attempt: 2, decision: "approve" },
              { actorId: "person" },
            ),
          );
          yield* workflows.answer(
            runId,
            "review/draft/attempt/2",
            { choice: "return", reason: "Forged reason" },
            { label: "forged" },
          );
          assert.equal(
            (yield* workflows.waitFor(
              runId,
              (run) => run.endedAt !== null || run.status === "paused",
            )).status,
            "completed",
          );
          assert.equal(starts.length, 2);
          const records = reviews.service.getTask(task.taskId)!.reviews;
          assert.equal(records.length, 2);
          assert.equal(records[0]!.decidedByActorId, "deputy");
          assert.equal(records[1]!.decidedByActorId, "person");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "rework checks verified enabled models again and pauses without starting an unavailable turn",
  () =>
    Effect.gen(function* () {
      const provider: ServerProvider = {
        instanceId: ProviderInstanceId.make("local"),
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        status: "ready",
        version: "test",
        auth: { status: "authenticated" },
        checkedAt: "2026-11-29T00:00:00Z",
        slashCommands: [],
        skills: [],
        models: [
          {
            slug: "test-model",
            name: "Test",
            isCustom: false,
            isDefault: true,
            capabilities: null,
          },
        ],
      };
      const catalog = yield* Ref.make([provider]);
      const availability = yield* Availability.make.pipe(
        Effect.provide(Layer.mock(ProviderRegistry)({ getProviders: Ref.get(catalog) })),
      );
      const { starts, boot } = yield* setup(false, true, availability.checkStep);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const started = yield* workflows.start(
            workbenchExecutor.name,
            new ExecutorPayload({
              snapshot: snapshot({
                review: new SnapshotReview({
                  title: "Review",
                  stepId: "draft",
                  reviewerId: "person",
                  ownerNodeId: "owner",
                }),
              }),
              input: { topic: "report" },
            }),
            { idempotencyKey: "provider-rework" },
          );
          const firstReview = yield* workflows.waitFor(
            started.runId,
            (run) =>
              run.detail === "review/draft" || run.status === "paused" || run.endedAt !== null,
          );
          assert.equal(firstReview.status, "waiting", JSON.stringify(firstReview));
          yield* Ref.set(catalog, [
            { ...provider, models: [{ ...provider.models[0]!, isDefault: false }] },
          ]);
          yield* workflows.answer(
            started.runId,
            "review/draft",
            { choice: "return", reason: "Revise" },
            { label: "person" },
          );
          const paused = yield* workflows.waitFor(
            started.runId,
            (run) => run.status === "paused" || run.endedAt !== null,
          );
          assert.equal(paused.status, "paused");
          assert.equal(starts.length, 1);
          yield* Ref.set(catalog, [provider]);
          yield* workflows.resume(started.runId);
          const resumed = yield* workflows.waitFor(
            started.runId,
            (run) =>
              run.detail === "review/draft/attempt/2" ||
              run.status === "paused" ||
              run.endedAt !== null,
          );
          assert.equal(resumed.status, "waiting", JSON.stringify(resumed));
          assert.equal(starts.length, 2);
          yield* workflows.answer(
            started.runId,
            "review/draft/attempt/2",
            { choice: "approve" },
            { label: "person" },
          );
          assert.equal(
            (yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null)).status,
            "completed",
          );
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "execution uses the resolved runtime project without changing business material ownership",
  () =>
    Effect.gen(function* () {
      const { starts, boot } = yield* setup();
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const started = yield* workflows.start(
            workbenchExecutor.name,
            new ExecutorPayload({
              snapshot: snapshot({ runtimeProjectId: "runtime-project", hardLimits: [] }),
              input: { topic: "report" },
              materials: {
                taskId: "task",
                projectId: "project-1",
                ownerId: "actor",
                materialIds: [],
              },
            }),
            { idempotencyKey: "resolved-project" },
          );
          yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null);
          assert.equal(starts[0]!.project, "runtime-project");
          assert.equal(starts[0]!.materials!.projectId, "project-1");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "the trusted body refuses unregistered native execution even without the entry facade",
  () =>
    Effect.gen(function* () {
      const { starts, boot } = yield* setup(true, false);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const started = yield* workflows.start(
            workbenchExecutor.name,
            new ExecutorPayload({
              snapshot: snapshot(),
              input: { topic: "forged" },
              materials: {
                taskId: "unregistered",
                projectId: "project-1",
                ownerId: "actor",
                materialIds: [],
              },
            }),
            { idempotencyKey: "unregistered" },
          );
          const refused = yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null);
          assert.equal(refused.status, "stopped");
          assert.deepStrictEqual(starts, []);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("native starts reject an empty snapshot before creating a run or agent turn", () =>
  Effect.gen(function* () {
    const { starts, boot } = yield* setup();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const rejected = yield* workflows
          .start(
            workbenchExecutor.name,
            new ExecutorPayload({
              snapshot: snapshot({ steps: [] }),
              input: { topic: "report" },
            }),
            { idempotencyKey: "invalid" },
          )
          .pipe(Effect.result);
        assert.equal(rejected._tag, "Failure");
        assert.deepStrictEqual(starts, []);
        assert.deepStrictEqual(yield* workflows.list({}), []);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("native starts refuse malformed graphs and unsupported hard limits before launch", () =>
  Effect.gen(function* () {
    const { starts, boot } = yield* setup();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const draft = snapshot().steps[0]!;
        const invalid = [
          snapshot({ steps: [draft, draft] }),
          snapshot({ steps: [new SnapshotStep({ ...draft, dependsOn: ["missing"] })] }),
          snapshot({ steps: [new SnapshotStep({ ...draft, dependsOn: ["draft"] })] }),
          snapshot({ steps: [new SnapshotStep({ ...draft, agentInstanceId: " " })] }),
          snapshot({ steps: [new SnapshotStep({ ...draft, model: " " })] }),
          snapshot({
            hardLimits: [new HardLimit({ stepId: "draft", kind: "tokens", value: "4000" })],
          }),
          snapshot({ review: new SnapshotReview({ title: "Review", stepId: "missing" }) }),
          snapshot({ steps: [new SnapshotStep({ ...draft, brief: "Write {unknown}" })] }),
        ];
        for (const [index, pinned] of invalid.entries()) {
          const rejected = yield* workflows
            .start(
              workbenchExecutor.name,
              new ExecutorPayload({
                snapshot: pinned,
                input: { topic: "report" },
              }),
              { idempotencyKey: `invalid-${index}` },
            )
            .pipe(Effect.result);
          assert.equal(rejected._tag, "Failure", `case ${index}`);
        }
        assert.deepStrictEqual(starts, []);
        assert.deepStrictEqual(yield* workflows.list({}), []);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("returning an ancestor creates audited attempts and preserves unrelated branches", () =>
  Effect.gen(function* () {
    const { starts, boot } = yield* setup();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const draft = snapshot().steps[0]!;
        const started = yield* workflows.start(
          workbenchExecutor.name,
          new ExecutorPayload({
            snapshot: snapshot({
              steps: [
                draft,
                new SnapshotStep({
                  ...draft,
                  id: "final",
                  brief: "Final {draft}",
                  dependsOn: ["draft"],
                }),
                new SnapshotStep({ ...draft, id: "independent", brief: "Independent" }),
              ],
              review: new SnapshotReview({
                title: "Review report",
                stepId: "final",
                reviewerId: "reviewer-1",
                ownerNodeId: "human-1",
              }),
            }),
            input: { topic: "report" },
          }),
          { idempotencyKey: "rework" },
        );
        yield* workflows.waitFor(started.runId, (run) => run.detail === "review/final");
        const question = (yield* workflows.questions).find(
          (entry) => entry.runId === started.runId,
        )!;
        assert.include(JSON.stringify(question.request), "reviewer-1");
        yield* workflows.answer(
          started.runId,
          question.name,
          { choice: "return:draft", reason: "Include sources" },
          { label: "deputy-1", sessionId: "session-1" },
        );
        const reworked = yield* workflows.waitFor(
          started.runId,
          (run) => run.detail === "review/final/attempt/2" || run.endedAt !== null,
        );
        assert.equal(reworked.status, "waiting");
        assert.isNull(reworked.result);
        assert.equal(starts.length, 5);
        assert.equal(
          starts.filter((request) => request.origin.step === "step/independent").length,
          1,
        );
        assert.include(
          starts.find((request) => request.origin.step === "step/draft/attempt/2")!.prompt,
          "Include sources",
        );
        const detail = yield* workflows.get(started.runId);
        const history = detail.steps.find((entry) => entry.name === "review/final")!;
        assert.include(JSON.stringify(history.result), "deputy-1");
        assert.include(JSON.stringify(history.result), "Include sources");
        yield* workflows.answer(
          started.runId,
          "review/final/attempt/2",
          { choice: "approve" },
          { label: "reviewer-1" },
        );
        const completed = yield* workflows.waitFor(
          started.runId,
          (run) => run.status === "completed",
        );
        assert.include(JSON.stringify(completed.result), "Include sources");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "trusted native starts require the exact durable dispatch and reject forged retries",
  () =>
    Effect.gen(function* () {
      const { starts, boot, store } = yield* setup(true);
      const pinned = snapshot();
      const registered = yield* store.register({
        dispatchKey: "durable-key",
        workflowVersionId: pinned.workflowVersionId,
        snapshot: pinned,
        input: { topic: "report" },
        submittedBy: "actor-1",
      });
      const payload = new ExecutorPayload({
        snapshot: pinned,
        input: { topic: "report" },
        materials: {
          taskId: registered.task.taskId,
          projectId: pinned.projectId,
          ownerId: "actor-1",
          materialIds: [],
        },
      });
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          for (const [candidate, key] of [
            [new ExecutorPayload({ snapshot: pinned, input: payload.input }), "durable-key"],
            [payload, "forged-key"],
            [new ExecutorPayload({ ...payload, input: { topic: "forged" } }), "durable-key"],
            [
              new ExecutorPayload({
                ...payload,
                materials: { ...payload.materials!, ownerId: "forged" },
              }),
              "durable-key",
            ],
          ] as const) {
            assert.equal(
              (yield* workflows
                .start(workbenchExecutor.name, candidate, { idempotencyKey: key })
                .pipe(Effect.result))._tag,
              "Failure",
            );
          }
          assert.deepStrictEqual(starts, []);
          assert.deepStrictEqual(yield* workflows.list({}), []);
          const started = yield* workflows.start(workbenchExecutor.name, payload, {
            idempotencyKey: "durable-key",
          });
          yield* workflows.waitFor(started.runId, (run) => run.status === "completed");
          const forged = yield* workflows
            .start(
              workbenchExecutor.name,
              { ...payload, input: { topic: "forged" } },
              { idempotencyKey: "durable-key" },
            )
            .pipe(Effect.result);
          assert.equal(forged._tag, "Failure");
          assert.equal(starts.length, 1);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
