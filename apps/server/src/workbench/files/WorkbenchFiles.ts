import * as Path from "effect/Path";
import type {
  WorkbenchMaterialReference,
  WorkbenchSavedReceipt,
  ChatFileAttachment,
} from "@t3tools/contracts";
import { ProjectRepository } from "@t3tools/workbench-core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../config.ts";
import { workbenchFileOwnerId } from "./fileOwner.ts";
import {
  createWorkbenchMaterialStore,
  WorkbenchMaterialAccessError,
  WorkbenchMaterialValidationError,
  type StageWorkbenchMaterialInput,
  type WorkbenchMaterialActor,
  type WorkbenchMaterialRead,
} from "./workbenchMaterials.ts";
import {
  createWorkbenchDeliveryService,
  WorkbenchDeliveryAccessError,
  WorkbenchDeliveryValidationError,
  type SaveFormalResultInput,
  type WorkbenchDeliverySink,
} from "./workbenchDelivery.ts";
import type { WorkbenchMaterialLimits } from "@t3tools/shared/workbenchMaterialsShared";
import { isSqliteContention } from "../workbenchSqlite.ts";

export class WorkbenchFilesError extends Schema.TaggedError<WorkbenchFilesError>()(
  "WorkbenchFilesError",
  {
    code: Schema.Literals(["invalid", "not_found", "conflict", "unavailable"]),
    message: Schema.String,
    retryable: Schema.optional(Schema.Literal(true)),
  },
) {}

export class WorkbenchFileTasks extends Context.Service<
  WorkbenchFileTasks,
  {
    readonly get: (taskId: string) => Effect.Effect<
      {
        readonly projectId: string;
        readonly taskId: string;
        readonly attemptId: string;
        readonly ownerId?: string | undefined;
        readonly materialIds?: readonly string[] | undefined;
        readonly status: "registered" | "launched" | "completed" | "failed";
      },
      WorkbenchFilesError
    >;
    readonly recover: (
      taskId: string,
    ) => Effect.Effect<
      Omit<SaveFormalResultInput, "actor" | "commit"> | undefined,
      WorkbenchFilesError
    >;
    readonly complete: (receipt: WorkbenchSavedReceipt) => Effect.Effect<void, WorkbenchFilesError>;
  }
>()("t3/workbench/files/WorkbenchFiles/WorkbenchFileTasks") {}

type Finalization = {
  readonly receipt: WorkbenchSavedReceipt;
  readonly committed: boolean;
};

type AutomaticFinalization = Finalization & { readonly retryable?: true };

type ScopeRequest = {
  readonly projectId: string;
  readonly actor: WorkbenchMaterialActor;
  readonly taskId?: string;
};
type ReadRequest = ScopeRequest & { readonly materialId: string };
type ReadMaterialRequest = ReadRequest & { readonly requireActive?: boolean };

export class WorkbenchFiles extends Context.Service<
  WorkbenchFiles,
  {
    readonly maxUploadBytes: number;
    readonly stage: (
      input: StageWorkbenchMaterialInput,
    ) => Effect.Effect<
      ReturnType<ReturnType<typeof createWorkbenchMaterialStore>["stage"]>,
      WorkbenchFilesError
    >;
    readonly list: (
      input: ScopeRequest,
    ) => Effect.Effect<
      ReturnType<ReturnType<typeof createWorkbenchMaterialStore>["list"]>,
      WorkbenchFilesError
    >;
    readonly read: (
      input: ReadMaterialRequest,
    ) => Effect.Effect<WorkbenchMaterialRead, WorkbenchFilesError>;
    readonly remove: (input: ReadRequest) => Effect.Effect<void, WorkbenchFilesError>;
    readonly capture: (
      input: ScopeRequest & { readonly taskId: string; readonly materialIds: readonly string[] },
    ) => Effect.Effect<void, WorkbenchFilesError>;
    readonly reserve: (
      input: ScopeRequest & { readonly taskId: string; readonly materialIds: readonly string[] },
    ) => Effect.Effect<void, WorkbenchFilesError>;
    readonly handoff: (
      input: ScopeRequest & {
        readonly taskId: string;
        readonly materialIds: readonly string[];
        readonly threadId: string;
      },
    ) => Effect.Effect<readonly ChatFileAttachment[], WorkbenchFilesError>;
    readonly finalize: (
      input: Omit<SaveFormalResultInput, "commit">,
    ) => Effect.Effect<AutomaticFinalization, WorkbenchFilesError>;
    readonly result: (input: ScopeRequest & { readonly taskId: string }) => Effect.Effect<
      {
        readonly receipt?: WorkbenchSavedReceipt;
        readonly taskStatus: string;
        readonly materials?: readonly WorkbenchMaterialReference[];
        readonly readError?: string;
      },
      WorkbenchFilesError
    >;
    readonly retry: (
      input: ScopeRequest & { readonly taskId: string },
    ) => Effect.Effect<Finalization, WorkbenchFilesError>;
  }
>()("t3/workbench/files/WorkbenchFiles") {}

const storageError = (message: string, cause: unknown) =>
  new WorkbenchFilesError({
    code: "unavailable",
    message,
    ...(isSqliteContention(cause) ? { retryable: true as const } : {}),
  });

const attempt = <Result>(body: () => Result) =>
  Effect.try({
    try: body,
    catch: (error) => {
      if (
        error instanceof WorkbenchMaterialValidationError ||
        error instanceof WorkbenchDeliveryValidationError
      )
        return new WorkbenchFilesError({ code: "invalid", message: error.message });
      const message = "无法访问工作台文件。";
      if (
        error instanceof WorkbenchMaterialAccessError ||
        error instanceof WorkbenchDeliveryAccessError
      )
        return new WorkbenchFilesError({ code: "not_found", message });
      return storageError(message, error);
    },
  });

export const layerAt = (config: {
  readonly storageRoot: string;
  readonly attachmentsDir?: string;
  readonly limits?: Partial<WorkbenchMaterialLimits>;
  readonly sink?: WorkbenchDeliverySink;
}) =>
  Layer.effect(
    WorkbenchFiles,
    Effect.gen(function* () {
      const projects = yield* ProjectRepository.ProjectRepository;
      const tasks = yield* WorkbenchFileTasks;
      const materials = yield* Effect.acquireRelease(
        Effect.sync(() => createWorkbenchMaterialStore(config)),
        (store) => Effect.sync(() => store.close()),
      );
      const delivery = yield* Effect.acquireRelease(
        Effect.sync(() =>
          createWorkbenchDeliveryService({
            storageRoot: config.storageRoot,
            ...(config.sink === undefined ? {} : { sink: config.sink }),
          }),
        ),
        (service) => Effect.sync(() => service.close()),
      );

      const access = Effect.fn("WorkbenchFiles.access")(function* (
        input: ScopeRequest,
        shared = false,
      ) {
        if (input.actor.kind !== "workbench-admin" || !input.actor.userId.trim())
          return yield* new WorkbenchFilesError({ code: "not_found", message: "需要管理员身份。" });
        if (
          !/^[A-Za-z0-9_-]{1,128}$/.test(input.projectId) ||
          (input.taskId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(input.taskId))
        )
          return yield* new WorkbenchFilesError({
            code: "invalid",
            message: "非法的项目或任务标识。",
          });
        const project = yield* projects
          .findById(input.projectId)
          .pipe(Effect.mapError((error) => storageError("无法读取项目。", error.cause)));
        if (project === null)
          return yield* new WorkbenchFilesError({ code: "not_found", message: "项目不存在。" });
        if (input.taskId === undefined) return undefined;
        const task = yield* tasks.get(input.taskId);
        if (
          task.projectId !== input.projectId ||
          (!shared &&
            task.ownerId !== undefined &&
            workbenchFileOwnerId(task.ownerId) !== workbenchFileOwnerId(input.actor.userId))
        )
          return yield* new WorkbenchFilesError({
            code: "not_found",
            message: "任务不在当前项目中。",
          });
        return task;
      });

      const finalize = Effect.fn("WorkbenchFiles.finalize")(function* (
        input: Omit<SaveFormalResultInput, "commit">,
        retrySaved = false,
      ): Effect.fn.Return<AutomaticFinalization, WorkbenchFilesError> {
        const task = yield* access(input, retrySaved);
        if (
          !task ||
          task.attemptId !== input.attemptId ||
          (task.status !== "launched" && task.status !== "completed")
        )
          return yield* new WorkbenchFilesError({
            code: "conflict",
            message: "任务尝试已变更或尚未执行。",
          });
        const outcome = yield* attempt(() => delivery.saveFormalResult(input, task));
        if (
          outcome.receipt.state !== "saved" ||
          !delivery.canMarkCompleted(outcome.receipt, input.actor, task)
        )
          return { receipt: outcome.receipt, committed: false };
        return yield* tasks.complete(outcome.receipt).pipe(
          Effect.catchDefect((cause) =>
            isSqliteContention(cause)
              ? Effect.fail(storageError("无法登记结果。", cause))
              : Effect.die(cause),
          ),
          Effect.match({
            onSuccess: () => ({ receipt: outcome.receipt, committed: true }),
            onFailure: (error) => ({
              receipt: outcome.receipt,
              committed: false,
              ...(!retrySaved && error.retryable ? { retryable: true as const } : {}),
            }),
          }),
        );
      });

      const pin = (
        input: ScopeRequest & { readonly taskId: string; readonly materialIds: readonly string[] },
      ) =>
        input.materialIds.length > 20
          ? Effect.fail(new WorkbenchFilesError({ code: "invalid", message: "材料数量超过上限。" }))
          : attempt(() =>
              materials.pin({ ...input, scope: { kind: "project", projectId: input.projectId } }),
            );

      return WorkbenchFiles.of({
        maxUploadBytes: materials.limits.maxMaterialBytes,
        stage: Effect.fn("WorkbenchFiles.stage")(function* (input) {
          yield* access({ projectId: input.scope.projectId, actor: input.actor });
          return yield* attempt(() => materials.stage(input));
        }),
        list: Effect.fn("WorkbenchFiles.list")(function* (input) {
          yield* access(input);
          return yield* attempt(() =>
            materials.list({ kind: "project", projectId: input.projectId }, input.actor),
          );
        }),
        read: Effect.fn("WorkbenchFiles.read")(function* (input) {
          const authorizedTask = yield* access(input, true);
          const request = {
            ...input,
            scope: { kind: "project", projectId: input.projectId } as const,
          };
          return yield* attempt(() =>
            input.taskId === undefined
              ? materials.read(request)
              : materials.readForTask({ ...request, taskId: input.taskId }, authorizedTask),
          );
        }),
        remove: Effect.fn("WorkbenchFiles.remove")(function* (input) {
          yield* access(input);
          return yield* attempt(() =>
            materials.remove({ ...input, scope: { kind: "project", projectId: input.projectId } }),
          );
        }),
        reserve: Effect.fn("WorkbenchFiles.reserve")(function* (input) {
          yield* access({ projectId: input.projectId, actor: input.actor });
          yield* pin(input);
        }),
        capture: Effect.fn("WorkbenchFiles.capture")(function* (input) {
          yield* access(input);
          yield* pin(input);
        }),
        handoff: Effect.fn("WorkbenchFiles.handoff")(function* (input) {
          yield* access(input);
          return yield* attempt(() =>
            input.materialIds.map((materialId) =>
              materials.toChatFileAttachment({
                scope: { kind: "project", projectId: input.projectId },
                actor: input.actor,
                taskId: input.taskId,
                threadId: input.threadId,
                materialId,
              }),
            ),
          );
        }),
        finalize,
        result: Effect.fn("WorkbenchFiles.result")(function* (input) {
          const task = yield* access(input, true);
          const receipt = yield* attempt(() =>
            delivery.getReceipt(input.taskId, input.actor, input.projectId, task),
          );
          const readError =
            receipt?.state === "saved"
              ? yield* attempt(() => delivery.readFormalResult(input, task)).pipe(
                  Effect.match({ onSuccess: () => undefined, onFailure: (error) => error.message }),
                )
              : undefined;
          const originalMaterials = (task?.materialIds ?? []).flatMap((materialId) => {
            try {
              return [
                materials.referenceForTask(
                  {
                    ...input,
                    scope: { kind: "project", projectId: input.projectId },
                    materialId,
                  },
                  task,
                ),
              ];
            } catch (error) {
              if (error instanceof WorkbenchMaterialAccessError) return [];
              throw error;
            }
          });
          return {
            ...(receipt === undefined ? {} : { receipt }),
            ...(readError === undefined ? {} : { readError }),
            ...(originalMaterials.length ? { materials: originalMaterials } : {}),
            taskStatus: task?.status ?? "pending",
          };
        }),
        retry: Effect.fn("WorkbenchFiles.retry")(function* (input) {
          const task = yield* access(input, true);
          const receipt = yield* attempt(() =>
            delivery.getReceipt(input.taskId, input.actor, input.projectId, task),
          );
          if (!receipt) {
            const recovered =
              task?.status === "launched" ? yield* tasks.recover(input.taskId) : undefined;
            if (
              !task ||
              !recovered ||
              recovered.projectId !== input.projectId ||
              recovered.taskId !== input.taskId ||
              recovered.attemptId !== task.attemptId
            )
              return yield* new WorkbenchFilesError({
                code: "not_found",
                message: "没有可重试的交付。",
              });
            return yield* finalize(
              {
                ...recovered,
                actor:
                  task.ownerId === undefined
                    ? input.actor
                    : { kind: "workbench-admin", userId: task.ownerId },
              },
              true,
            );
          }
          if (task?.status === "completed" && receipt.state === "saved")
            return { receipt, committed: true };
          return yield* finalize(
            {
              projectId: receipt.projectId,
              taskId: receipt.taskId,
              attemptId: receipt.attemptId,
              summary: receipt.summary,
              files: receipt.files,
              ...(receipt.text === undefined ? {} : { text: receipt.text }),
              actor: input.actor,
            },
            true,
          );
        }),
      });
    }),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layerAt({
      storageRoot: path.join(config.stateDir, "workbench", "files"),
      attachmentsDir: config.attachmentsDir,
    });
  }),
);
