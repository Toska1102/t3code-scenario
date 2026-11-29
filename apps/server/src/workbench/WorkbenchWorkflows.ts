import type * as NodeSqlite from "node:sqlite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { CreateWorkflowRequest } from "../../../../packages/workbench-contracts/src/workflow/api.ts";
import type { WorkflowDraft } from "../../../../packages/workbench-contracts/src/workflow/types.ts";
import type { WorkflowGenerator } from "../../../../packages/workbench-core/src/workflow/generator.ts";
import type { WorkflowProjectContext } from "../../../../packages/workbench-contracts/src/workflow/api.ts";
import {
  createWorkflowService,
  WorkflowRevisionConflict,
} from "../../../../packages/workbench-core/src/workflow/service.ts";
import {
  workflowDispatchDefinition,
  workflowDispatchForm,
  WorkflowDispatchUnsupported,
} from "../../../../packages/workbench-core/src/workflow/dispatch.ts";
import {
  openSqliteWorkflowStore,
  WorkflowScopeError,
  WorkflowHistoryTooLarge,
  WorkflowSubmissionConflict,
} from "../../../../packages/workbench-adapters/src/sqlite/workflowStore.ts";

export class WorkflowRequestError extends Schema.TaggedError<WorkflowRequestError>()(
  "WorkflowRequestError",
  {
    status: Schema.Literals([400, 404, 409, 422, 500]),
    code: Schema.String,
    message: Schema.String,
  },
) {}

export type WorkflowCommand = { projectId: string } & (
  | { action: "list" }
  | { action: "create"; input: CreateWorkflowRequest }
  | { action: "load"; workflowId: string }
  | { action: "history"; workflowId: string; beforeVersion?: number }
  | { action: "save" | "confirm" | "generate"; workflowId: string; draft: WorkflowDraft }
  | { action: "version" | "dispatch" | "form"; workflowId: string; versionNumber: number }
  | { action: "revise"; workflowId: string; versionNumber: number; revision: number }
);

export class WorkflowDatabase extends Context.Service<
  WorkflowDatabase,
  {
    readonly db: NodeSqlite.DatabaseSync;
    readonly generator?: WorkflowGenerator;
    readonly generatorForProject?: (
      project: WorkflowProjectContext["project"],
    ) => Promise<WorkflowGenerator>;
  }
>()("t3/workbench/WorkbenchWorkflows/WorkflowDatabase") {}

export class WorkbenchWorkflows extends Context.Service<
  WorkbenchWorkflows,
  {
    readonly execute: (
      command: WorkflowCommand,
      actor: string,
      replayIdentity: string,
    ) => Effect.Effect<unknown, WorkflowRequestError>;
  }
>()("t3/workbench/WorkbenchWorkflows") {}

const isWorkflowScopeError = Schema.is(WorkflowScopeError);
const isWorkflowHistoryTooLarge = Schema.is(WorkflowHistoryTooLarge);
const isWorkflowSubmissionConflict = Schema.is(WorkflowSubmissionConflict);
const isWorkflowRevisionConflict = Schema.is(WorkflowRevisionConflict);
const isWorkflowDispatchUnsupported = Schema.is(WorkflowDispatchUnsupported);

export const layer = Layer.effect(
  WorkbenchWorkflows,
  Effect.gen(function* () {
    const { db, generator, generatorForProject } = yield* WorkflowDatabase;
    const random = yield* SecureRandom.SecureRandom;
    const stores = new Map<string, ReturnType<typeof openSqliteWorkflowStore>>();
    const execute = Effect.fn("WorkbenchWorkflows.execute")(function* (
      command: WorkflowCommand,
      actor: string,
      replayIdentity: string,
    ) {
      const id = yield* random.uuidV4();
      const timestamp = DateTime.formatIso(yield* DateTime.now);
      return yield* Effect.tryPromise({
        try: async (signal) => {
          let store = stores.get(command.projectId);
          if (!store) {
            store = openSqliteWorkflowStore(db, command.projectId);
            stores.set(command.projectId, store);
          }
          const context = store.context();
          const scopedGenerator =
            command.action === "generate" && generatorForProject
              ? await generatorForProject(context.project)
              : generator;
          const service = createWorkflowService({
            store: {
              ...store,
              createDraft: (draft, key) => store.createDraft(draft, key, replayIdentity),
            },
            ...(scopedGenerator ? { generator: scopedGenerator } : {}),
            currentTeamGraph: async () => store.context().teamGraph,
            actor: () => actor,
            now: () => timestamp,
            newId: () => id,
          });
          if (command.action === "list") return { ...context, drafts: await store.listDrafts() };
          if (command.action === "create") {
            const seen = new Set<string>();
            const problems = command.input.materials
              .filter((material) => {
                const name = material.fileName.trim();
                if (
                  !name ||
                  name === "." ||
                  name === ".." ||
                  /[/\\\x00]/.test(name) ||
                  !material.id ||
                  seen.has(name)
                )
                  return true;
                seen.add(name);
                return false;
              })
              .map((material) => ({
                code: "project.material.invalid",
                target: { kind: "material", id: material.id },
                message: "文件名无效或重复，请重新选择。",
              }));
            if (problems.length) return { ok: false, problems };
            return {
              ok: true,
              value: await service.createDraft(command.input, command.input.submissionKey),
            };
          }
          const draft = await service.loadDraft(command.workflowId);
          if (!draft) throw new WorkflowScopeError({ message: "找不到这个项目下的工作流。" });
          switch (command.action) {
            case "load":
              return { ...context, draft, versions: await service.listHistory(command.workflowId) };
            case "history":
              return service.listHistory(command.workflowId, command.beforeVersion);
            case "save":
              return service.saveDraft(command.draft);
            case "confirm":
              return service.confirmDraft(
                command.workflowId,
                command.draft.revision,
                command.draft,
              );
            case "generate":
              return service.generateSteps(
                command.workflowId,
                command.draft.revision,
                command.draft,
                signal,
              );
            case "revise":
              return service.startRevision(
                command.workflowId,
                command.versionNumber,
                command.revision,
              );
            case "version":
            case "form":
            case "dispatch": {
              const version = await store.getVersion(command.workflowId, command.versionNumber);
              if (!version) throw new WorkflowScopeError({ message: "找不到这个工作流版本。" });
              return command.action === "dispatch"
                ? workflowDispatchDefinition(version)
                : command.action === "form"
                  ? workflowDispatchForm(version)
                  : version;
            }
          }
        },
        catch: (cause) => {
          if (isWorkflowSubmissionConflict(cause))
            return new WorkflowRequestError({
              status: 409,
              code: "workflow.submission.conflict",
              message: "无法重放这次草稿提交。请检查项目中的工作流后重试。",
            });
          if (isWorkflowScopeError(cause))
            return new WorkflowRequestError({
              status: 404,
              code: "workflow.notFound",
              message: cause.message,
            });
          if (isWorkflowHistoryTooLarge(cause))
            return new WorkflowRequestError({
              status: 422,
              code: "workflow.history.tooLarge",
              message: cause.message,
            });
          if (isWorkflowRevisionConflict(cause))
            return new WorkflowRequestError({
              status: 409,
              code: "draft.revision.conflict",
              message: cause.message,
            });
          if (isWorkflowDispatchUnsupported(cause))
            return new WorkflowRequestError({
              status: 422,
              code: "dispatch.snapshot.unsupported",
              message: cause.message,
            });
          return new WorkflowRequestError({
            status: 500,
            code: "workflow.persistence.failed",
            message: "工作流操作失败，请重试。",
          });
        },
      });
    });
    return WorkbenchWorkflows.of({ execute });
  }),
);
