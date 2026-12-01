// @effect-diagnostics nodeBuiltinImport:off extendsNativeError:off globalDate:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { createFileDatabase, writeImmutable } from "./fileDatabase.ts";
import {
  WORKBENCH_ADMIN_SESSION_SUBJECTS,
  WORKBENCH_ENVIRONMENT_ADMIN,
  workbenchFileOwnerId,
} from "./fileOwner.ts";

import { ChatAttachmentId, type ChatFileAttachment } from "@t3tools/contracts";

import {
  createDeterministicAttachmentId,
  attachmentFileExtension,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../../attachmentStore.ts";

import {
  WORKBENCH_MATERIAL_DEFAULT_LIMITS,
  materialExtension,
  validateWorkbenchMaterialName,
  workbenchMaterialMimeType,
  validateWorkbenchMaterialBytes,
  type WorkbenchMaterialLimits,
} from "@t3tools/shared/workbenchMaterialsShared";

export {
  WORKBENCH_MATERIAL_DEFAULT_LIMITS,
  materialExtension,
  validateWorkbenchMaterialName,
} from "@t3tools/shared/workbenchMaterialsShared";
export type { WorkbenchMaterialLimits } from "@t3tools/shared/workbenchMaterialsShared";

export type WorkbenchMaterialScope = { readonly kind: "project"; readonly projectId: string };

export type WorkbenchTaskFileAccess = {
  readonly projectId: string;
  readonly taskId: string;
};

export function permitsWorkbenchTaskFiles(
  access: WorkbenchTaskFileAccess | undefined,
  projectId: string,
  taskId: string | undefined,
): boolean {
  return access?.projectId === projectId && access.taskId === taskId;
}

export type WorkbenchMaterialActor =
  | { readonly kind: "workbench-admin"; readonly userId: string }
  | { readonly kind: "unauthenticated" };

export type WorkbenchMaterial = {
  readonly materialId: string;
  readonly scope: WorkbenchMaterialScope;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly digest: string;
  readonly stagedAt: string;
};

export type WorkbenchMaterialRead = WorkbenchMaterial & {
  readonly bytes: Uint8Array;
  /** Absolute staged path, for handing the file to an agent run. */
  readonly absolutePath: string;
};

export class WorkbenchMaterialAccessError extends Error {}

/** Wraps shared validation failures so callers can distinguish user errors from access errors. */
export class WorkbenchMaterialValidationError extends Error {}

const MATERIAL_ID_PREFIX = "wbmat-";
const MATERIAL_ID_PATTERN = /^wbmat-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type StageWorkbenchMaterialInput = {
  readonly scope: WorkbenchMaterialScope;
  readonly actor: WorkbenchMaterialActor;
  readonly file: { readonly name: string; readonly mimeType: string; readonly bytes: Uint8Array };
  readonly uploadId?: string;
  readonly previousMaterialId?: string;
};

/** Wraps the shared validator to raise the typed server-side error. */
function requireValidMaterialName(rawName: string, limits: WorkbenchMaterialLimits): string {
  try {
    return validateWorkbenchMaterialName(rawName, limits);
  } catch (error) {
    throw new WorkbenchMaterialValidationError(
      error instanceof Error ? error.message : "文件名不合法。",
    );
  }
}

/**
 * Store for workbench materials (spec stories 17 and 28): real bytes, stable generated ids,
 * write-once staged artifacts, and reads scoped to the owning project. Disk names come from
 * the generated id and a whitelisted extension only — user input never enters a path.
 */
export function createWorkbenchMaterialStore(input: {
  readonly storageRoot: string;
  readonly attachmentsDir?: string;
  readonly limits?: Partial<WorkbenchMaterialLimits>;
  readonly idGenerator?: () => string;
  readonly now?: () => Date;
}) {
  const limits: WorkbenchMaterialLimits = { ...WORKBENCH_MATERIAL_DEFAULT_LIMITS, ...input.limits };
  const root = NodePath.resolve(input.storageRoot);
  const attachmentsDir = input.attachmentsDir ?? NodePath.join(root, "attachments");
  const idGenerator =
    input.idGenerator ?? (() => `${MATERIAL_ID_PREFIX}${NodeCrypto.randomUUID()}`);
  const now = input.now ?? (() => new Date());
  const database = createFileDatabase(root);

  function allMaterials(actor: WorkbenchMaterialActor): WorkbenchMaterial[] {
    requireAdmin(actor);
    return database
      .open()
      .prepare("SELECT payload FROM materials WHERE active = 1 AND ready = 1 AND owner_id = ?")
      .all(actor.kind === "workbench-admin" ? workbenchFileOwnerId(actor.userId) : "")
      .map((row) => JSON.parse(String(row.payload)) as WorkbenchMaterial);
  }

  function requireAdmin(actor: WorkbenchMaterialActor): void {
    // First workbench version: every authenticated user is an admin (spec §1 通用交互约定).
    if (actor.kind !== "workbench-admin" || !actor.userId.trim()) {
      throw new WorkbenchMaterialAccessError("未授权：需要工作台管理员身份。");
    }
  }

  function materialPath(material: WorkbenchMaterial): string {
    // `.bin` keeps the stored name independent of user input; the original name lives in the record.
    const { projectId } = material.scope;
    if (
      !/^[A-Za-z0-9_-]{1,128}$/.test(projectId) ||
      !MATERIAL_ID_PATTERN.test(material.materialId)
    ) {
      throw new WorkbenchMaterialAccessError("非法的项目或材料标识。");
    }
    const directory = NodePath.join(root, "projects", projectId, "materials");
    const filePath = NodePath.resolve(directory, `${material.materialId}.bin`);
    if (!filePath.startsWith(`${directory}${NodePath.sep}`)) {
      throw new WorkbenchMaterialAccessError("非法的存储路径。");
    }
    return filePath;
  }

  function lookupAuthorized(
    scope: WorkbenchMaterialScope,
    materialId: string,
    actor: WorkbenchMaterialActor,
    taskId?: string,
    authorizedTask?: WorkbenchTaskFileAccess,
  ): WorkbenchMaterial {
    requireAdmin(actor);
    if (!MATERIAL_ID_PATTERN.test(materialId)) {
      throw new WorkbenchMaterialAccessError("非法的材料标识。");
    }
    const row = database
      .open()
      .prepare(`SELECT payload FROM materials WHERE id = ? AND ready = 1
      AND ((owner_id = ? AND active = 1) OR EXISTS (
        SELECT 1 FROM material_pins WHERE material_id = materials.id AND task_id = ? AND project_id = ?
        AND (materials.owner_id = ? OR ? = 1)))`)
      .get(
        materialId,
        actor.kind === "workbench-admin" ? workbenchFileOwnerId(actor.userId) : "",
        taskId ?? "",
        scope.projectId,
        actor.kind === "workbench-admin" ? workbenchFileOwnerId(actor.userId) : "",
        permitsWorkbenchTaskFiles(authorizedTask, scope.projectId, taskId) ? 1 : 0,
      );
    const material = row ? (JSON.parse(String(row.payload)) as WorkbenchMaterial) : undefined;
    if (!material || material.scope.projectId !== scope.projectId) {
      throw new WorkbenchMaterialAccessError("材料不存在或不在当前范围内。");
    }
    return material;
  }

  return {
    limits,
    close: database.close,

    stage(
      input: StageWorkbenchMaterialInput,
    ): WorkbenchMaterial & { readonly absolutePath: string } {
      requireAdmin(input.actor);
      if (input.actor.kind === "workbench-admin")
        input = {
          ...input,
          actor: { ...input.actor, userId: workbenchFileOwnerId(input.actor.userId) },
        };
      const name = requireValidMaterialName(input.file.name, limits);
      if (materialExtension(name, limits) === null) {
        throw new WorkbenchMaterialValidationError("不支持的文件类型。");
      }
      if (input.file.bytes.byteLength === 0) {
        throw new WorkbenchMaterialValidationError("文件内容不能为空。");
      }
      if (input.file.bytes.byteLength > limits.maxMaterialBytes) {
        throw new WorkbenchMaterialValidationError(
          `文件不能超过 ${Math.floor(limits.maxMaterialBytes / (1024 * 1024))} MiB。`,
        );
      }
      let mimeType: string;
      try {
        mimeType = workbenchMaterialMimeType(name, input.file.mimeType);
        validateWorkbenchMaterialBytes(name, input.file.bytes);
      } catch {
        throw new WorkbenchMaterialValidationError("文件内容或 MIME 类型不合法。");
      }
      if (input.uploadId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(input.uploadId))
        throw new WorkbenchMaterialValidationError("非法的上传标识。");
      const uploadActors =
        input.actor.kind === "workbench-admin" && input.actor.userId === WORKBENCH_ENVIRONMENT_ADMIN
          ? [
              input.actor,
              ...WORKBENCH_ADMIN_SESSION_SUBJECTS.map((userId) => ({ ...input.actor, userId })),
            ]
          : [input.actor];
      const candidateIds =
        input.uploadId === undefined
          ? [idGenerator()]
          : uploadActors.map((actor) => {
              const key = NodeCrypto.createHash("sha256")
                .update(JSON.stringify([input.scope, actor, input.uploadId]))
                .digest("hex");
              return `wbmat-${key.slice(0, 8)}-${key.slice(8, 12)}-${key.slice(12, 16)}-${key.slice(16, 20)}-${key.slice(20, 32)}`;
            });
      const candidate: WorkbenchMaterial = {
        materialId: candidateIds[0]!,
        scope: input.scope,
        name,
        mimeType,
        sizeBytes: input.file.bytes.byteLength,
        digest: NodeCrypto.createHash("sha256").update(input.file.bytes).digest("hex"),
        stagedAt: now().toISOString(),
      };
      const candidatePath = materialPath(candidate);
      return database.transaction((connection) => {
        let material = candidate;
        const find = connection.prepare("SELECT * FROM materials WHERE id = ?");
        const existing = candidateIds.map((id) => find.get(id)).find((row) => row !== undefined);
        if (existing) {
          const known = JSON.parse(String(existing.payload)) as WorkbenchMaterial;
          if (
            existing.active !== 1 ||
            existing.owner_id !==
              (input.actor.kind === "workbench-admin" ? input.actor.userId : "") ||
            known.scope.projectId !== input.scope.projectId ||
            known.digest !== candidate.digest ||
            known.name !== candidate.name ||
            known.mimeType !== candidate.mimeType
          )
            throw new WorkbenchMaterialAccessError("上传标识冲突。");
          material = known;
        } else {
          if (input.previousMaterialId) {
            lookupAuthorized(input.scope, input.previousMaterialId, input.actor);
            connection
              .prepare("INSERT INTO material_replacements VALUES (?, ?)")
              .run(input.previousMaterialId, candidate.materialId);
          }
          const count = connection
            .prepare(
              `SELECT count(*) AS count FROM materials WHERE project_id = ? AND active = 1 AND id NOT IN (SELECT previous_id FROM material_replacements)`,
            )
            .get(input.scope.projectId);
          if (Number(count?.count) >= limits.maxMaterialsPerScope)
            throw new WorkbenchMaterialValidationError("材料数量已达上限。");
          connection
            .prepare("INSERT INTO materials VALUES (?, ?, ?, 1, 0, ?)")
            .run(
              candidate.materialId,
              input.scope.projectId,
              input.actor.kind === "workbench-admin" ? input.actor.userId : "",
              JSON.stringify(candidate),
            );
        }
        const absolutePath = material === candidate ? candidatePath : materialPath(material);
        writeImmutable(absolutePath, input.file.bytes);
        connection.prepare("UPDATE materials SET ready = 1 WHERE id = ?").run(material.materialId);
        connection
          .prepare(
            "UPDATE materials SET active = 0 WHERE id IN (SELECT previous_id FROM material_replacements WHERE material_id = ?)",
          )
          .run(material.materialId);
        connection
          .prepare("DELETE FROM material_replacements WHERE material_id = ?")
          .run(material.materialId);
        return { ...material, absolutePath };
      });
    },

    list(
      scope: WorkbenchMaterialScope,
      actor: WorkbenchMaterialActor,
    ): ReadonlyArray<WorkbenchMaterial> {
      requireAdmin(actor);
      return allMaterials(actor).filter((material) => material.scope.projectId === scope.projectId);
    },

    read(input: {
      readonly scope: WorkbenchMaterialScope;
      readonly actor: WorkbenchMaterialActor;
      readonly materialId: string;
    }): WorkbenchMaterialRead {
      requireAdmin(input.actor);
      const material = lookupAuthorized(input.scope, input.materialId, input.actor);
      const filePath = materialPath(material);
      let bytes: Buffer;
      try {
        bytes = NodeFS.readFileSync(filePath);
      } catch {
        throw new WorkbenchMaterialAccessError("读取材料失败。");
      }
      const digest = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
      if (digest !== material.digest) {
        throw new WorkbenchMaterialAccessError("工件内容与暂存摘要不一致。");
      }
      return { ...material, bytes: new Uint8Array(bytes), absolutePath: filePath };
    },

    remove(input: {
      readonly scope: WorkbenchMaterialScope;
      readonly actor: WorkbenchMaterialActor;
      readonly materialId: string;
    }): void {
      requireAdmin(input.actor);
      const owner =
        input.actor.kind === "workbench-admin" ? workbenchFileOwnerId(input.actor.userId) : "";
      const result = database
        .open()
        .prepare(
          "UPDATE materials SET active = 0 WHERE id = ? AND project_id = ? AND owner_id = ? AND ready = 1",
        )
        .run(input.materialId, input.scope.projectId, owner);
      if (Number(result.changes) === 0)
        throw new WorkbenchMaterialAccessError("材料不存在或不在当前范围内。");
    },

    /**
     * Swap a material for an already-staged one. The old material is only dropped after the
     * replacement exists, so a failed upload never loses the original (spec 02.01 添加附件).
     */
    replace(input: {
      readonly scope: WorkbenchMaterialScope;
      readonly actor: WorkbenchMaterialActor;
      readonly previousMaterialId: string;
      readonly stagedMaterialId: string;
    }): void {
      requireAdmin(input.actor);
      const previous = lookupAuthorized(input.scope, input.previousMaterialId, input.actor);
      lookupAuthorized(input.scope, input.stagedMaterialId, input.actor);
      if (input.previousMaterialId === input.stagedMaterialId) return;
      database
        .open()
        .prepare("UPDATE materials SET active = 0 WHERE id = ?")
        .run(previous.materialId);
    },

    pin(
      input: {
        readonly scope: WorkbenchMaterialScope;
        readonly actor: WorkbenchMaterialActor;
        readonly taskId: string;
        readonly materialIds: readonly string[];
      },
      authorizedTask?: WorkbenchTaskFileAccess,
    ): void {
      requireAdmin(input.actor);
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.taskId))
        throw new WorkbenchMaterialValidationError("非法的任务标识。");
      database.transaction((connection) => {
        for (const materialId of input.materialIds) {
          lookupAuthorized(input.scope, materialId, input.actor, input.taskId, authorizedTask);
          connection
            .prepare("INSERT OR IGNORE INTO material_pins VALUES (?, ?, ?)")
            .run(input.scope.projectId, input.taskId, materialId);
          this.readForTask({ ...input, materialId }, authorizedTask);
        }
      });
    },

    referenceForTask(
      input: {
        readonly scope: WorkbenchMaterialScope;
        readonly actor: WorkbenchMaterialActor;
        readonly taskId: string;
        readonly materialId: string;
      },
      authorizedTask?: WorkbenchTaskFileAccess,
    ): WorkbenchMaterial {
      const pinned = database
        .open()
        .prepare(
          "SELECT 1 FROM material_pins WHERE project_id = ? AND task_id = ? AND material_id = ?",
        )
        .get(input.scope.projectId, input.taskId, input.materialId);
      if (!pinned) throw new WorkbenchMaterialAccessError("材料不在当前任务内。");
      return lookupAuthorized(
        input.scope,
        input.materialId,
        input.actor,
        input.taskId,
        authorizedTask,
      );
    },

    readForTask(
      input: {
        readonly scope: WorkbenchMaterialScope;
        readonly actor: WorkbenchMaterialActor;
        readonly taskId: string;
        readonly materialId: string;
        readonly requireActive?: boolean;
      },
      authorizedTask?: WorkbenchTaskFileAccess,
    ): WorkbenchMaterialRead {
      const material = this.referenceForTask(input, authorizedTask);
      if (input.requireActive) lookupAuthorized(input.scope, input.materialId, input.actor);
      const absolutePath = materialPath(material);
      const bytes = new Uint8Array(NodeFS.readFileSync(absolutePath));
      if (NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== material.digest)
        throw new WorkbenchMaterialAccessError("工件摘要不一致。");
      return { ...material, absolutePath, bytes };
    },

    /** Real T3 attachment handoff: a wire-valid `ChatFileAttachment` for a T3 thread. */
    toChatFileAttachment(input: {
      readonly scope: WorkbenchMaterialScope;
      readonly actor: WorkbenchMaterialActor;
      readonly materialId: string;
      readonly threadId: string;
      readonly taskId?: string;
    }): ChatFileAttachment {
      const read =
        input.taskId === undefined
          ? this.read(input)
          : this.readForTask({ ...input, taskId: input.taskId });
      const threadSegment = toSafeThreadAttachmentSegment(input.threadId);
      if (!threadSegment) {
        throw new WorkbenchMaterialValidationError("非法的线程标识。");
      }
      const attachmentId = createDeterministicAttachmentId(
        input.threadId,
        `workbench-material:${read.materialId}:${read.digest}`,
      );
      if (!attachmentId) {
        throw new WorkbenchMaterialValidationError("无法生成附件标识。");
      }
      const attachment: ChatFileAttachment = {
        type: "file",
        id: ChatAttachmentId.make(`${attachmentId}-${attachmentFileExtension(read.name).slice(1)}`),
        name: read.name,
        mimeType: read.mimeType,
        sizeBytes: read.sizeBytes,
      };
      const path = resolveAttachmentPath({ attachmentsDir, attachment });
      if (!path) throw new WorkbenchMaterialAccessError("无法解析附件路径。");
      writeImmutable(path, read.bytes);
      return attachment;
    },
  };
}

export type WorkbenchMaterialStore = ReturnType<typeof createWorkbenchMaterialStore>;
