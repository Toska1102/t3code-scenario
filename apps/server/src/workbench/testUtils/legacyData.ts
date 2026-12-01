// @effect-diagnostics nodeBuiltinImport:off -- Construct an anonymized database with legacy row payloads.
import * as NodeSqlite from "node:sqlite";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { openOrganizationRepository } from "../../../../../packages/workbench-adapters/src/sqlite/organizationRepository.ts";
import { layerSchema } from "../../../../../packages/workbench-adapters/src/sqlite/schema.ts";
import { createWorkbenchReviewSqliteStore } from "../../../../../packages/workbench-adapters/src/sqlite/workbenchReviewSqliteStore.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as WorkflowStore from "../../workflows/WorkflowStore.ts";
import { openGoalStore } from "../WorkbenchGoalStore.ts";
import { createWorkbenchDeliveryService } from "../files/workbenchDelivery.ts";
import { createWorkbenchMaterialStore } from "../files/workbenchMaterials.ts";

export const legacyMaterialId = "wbmat-5c79c174-e1d6-4887-b138-71b4e05da27e";
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const savedAt = "2026-01-01T00:00:00.000Z";
const taskId = "saved-task";
const runId = "saved-run";
const dispatchKey = "saved-dispatch";
const executorName = "t3-workbench/task-executor";

export const seedLegacyData = Effect.fn("Test.seedLegacyData")(function* (
  stateDir: string,
  projectDirectory: string,
) {
  const filename = `${stateDir}/statev2.sqlite`;
  yield* Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: 117 });
    const context = yield* Layer.build(Layer.mergeAll(layerSchema, WorkflowStore.layer));
    const runs = yield* WorkflowStore.WorkflowStore.pipe(Effect.provideContext(context));
    yield* runs.runStarted({
      runId,
      workflow: executorName,
      version: 1,
      engineTag: "legacy-fixture",
      idempotencyKey: dispatchKey,
      input: {},
    });
    yield* runs.stepStarted(runId, "step/draft", "agent");
    yield* runs.stepResult(runId, "step/draft", { text: "Archived step output" }, "Archived step");
    yield* runs.stepEnded(runId, "step/draft", "completed", null);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })), Effect.scoped);

  yield* Effect.promise(async () => {
    using db = new NodeSqlite.DatabaseSync(filename);
    db.prepare(`UPDATE workflow_runs SET status = 'completed', result_json = ?, ended_at = ?
      WHERE run_id = ?`).run(
      json({ summary: "Approved", text: "Archived delivery" }),
      savedAt,
      runId,
    );
    db.prepare("INSERT INTO workbench_teams VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      "legacy-team",
      "legacy-team",
      "Legacy Team",
      null,
      savedAt,
      savedAt,
      "fixture",
      "fixture",
    );
    const project = db.prepare("INSERT INTO workbench_projects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const id of ["legacy-project", "deleted-project"]) {
      project.run(
        id,
        id,
        "legacy-team",
        id,
        projectDirectory,
        savedAt,
        savedAt,
        "fixture",
        "fixture",
      );
    }
    const teams = openOrganizationRepository(db, "fixture");
    const initial = await teams.load("legacy-team");
    if (!initial) throw new Error("Legacy team fixture was not created");
    for (const revision of [1, 2]) {
      await teams.save("legacy-team", revision - 1, {
        team: { name: "Legacy Team", description: `Organization revision ${revision}` },
        organization: initial.organization,
      });
    }
    const task = {
      taskId,
      projectId: "legacy-project",
      teamId: "legacy-team",
      dispatchKey,
      workflowVersionId: "legacy-workflow@1",
      executorName,
      executorVersion: 1,
      submittedBy: "desktop-bootstrap",
      runId,
      input: { title: "Archived task" },
      status: "completed",
      materialIds: [legacyMaterialId],
      createdAt: savedAt,
      updatedAt: savedAt,
      snapshot: {
        projectId: "legacy-project",
        teamId: "legacy-team",
        workflowVersionId: "legacy-workflow@1",
        organizationRevision: 1,
        steps: [
          { id: "draft", name: "Draft", agentInstanceId: "pi", model: "fixture", brief: "Draft" },
        ],
      },
    };
    const put = db.prepare("INSERT INTO workflow_store VALUES (?, ?, ?)");
    put.run(`workbench/task/${taskId}`, json(task), savedAt);
    put.run(`workbench/task-by-key/${dispatchKey}`, json(task), savedAt);
    put.run(
      `workbench/result/${taskId}`,
      json({
        resultId: "archived-result",
        taskId,
        summary: "Approved",
        text: "Archived delivery",
        savedAt,
      }),
      savedAt,
    );
    put.run("workbench/task/deleted-task", json({ ...task, taskId: "deleted-task" }), savedAt);
    openGoalStore(db);
    db.prepare("INSERT INTO workbench_goals VALUES (?, ?, ?, ?, ?)").run(
      "saved-goal",
      "legacy-project",
      "saved-goal",
      "Archived goal",
      json({
        taskId: "saved-goal",
        projectId: "legacy-project",
        teamId: "legacy-team",
        actor: "desktop-bootstrap",
        goal: "Archived goal",
        status: "completed",
        message: "Completed before the upgrade",
        result: { id: "archived-goal-result", text: "Archived goal result" },
        planSaved: true,
        steps: [],
        messages: [],
      }),
    );
    createWorkbenchReviewSqliteStore(db).createTask({
      task: {
        taskId,
        steps: [
          {
            stepId: "approval",
            dependsOn: [],
            executor: "Reviewer",
            reviewerId: "legacy-reviewer",
          },
        ],
      },
      stepRuns: { approval: { stepId: "approval", attempt: 1, status: "approved" } },
      reviews: [
        {
          taskId,
          stepId: "approval",
          attempt: 1,
          status: "approved",
          assignedReviewerId: "legacy-reviewer",
          decidedByActorId: "legacy-deputy",
          decidedAt: savedAt,
        },
      ],
      version: 1,
    });
    db.exec(
      "INSERT INTO workbench_tombstones VALUES ('manual', 'deleted-task'), ('project', 'deleted-project')",
    );
  });

  yield* Effect.sync(() => {
    const storageRoot = `${stateDir}/workbench/files`;
    const materials = createWorkbenchMaterialStore({
      storageRoot,
      idGenerator: () => legacyMaterialId,
    });
    const deliveries = createWorkbenchDeliveryService({ storageRoot });
    const actor = { kind: "workbench-admin", userId: "desktop-bootstrap" } as const;
    const scope = { kind: "project", projectId: "legacy-project" } as const;
    try {
      materials.stage({
        scope,
        actor,
        file: {
          name: "notes.txt",
          mimeType: "text/plain",
          bytes: new TextEncoder().encode("Archived file bytes"),
        },
      });
      materials.pin({ scope, actor, taskId, materialIds: [legacyMaterialId] });
      const { receipt } = deliveries.saveFormalResult({
        projectId: scope.projectId,
        taskId,
        attemptId: runId,
        actor,
        summary: "Approved",
        text: "Archived delivery",
        files: [{ materialId: legacyMaterialId }],
      });
      if (receipt.state !== "saved") throw new Error("Legacy delivery fixture did not save");
    } finally {
      deliveries.close();
      materials.close();
    }
    using db = new NodeSqlite.DatabaseSync(`${storageRoot}/files.sqlite`);
    db.exec(
      "UPDATE materials SET owner_id = 'desktop-bootstrap'; UPDATE deliveries SET owner_id = 'desktop-bootstrap'",
    );
  });
}, Effect.scoped);
