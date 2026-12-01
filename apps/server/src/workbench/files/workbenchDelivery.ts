// @effect-diagnostics nodeBuiltinImport:off extendsNativeError:off globalDate:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { createFileDatabase, writeImmutable } from "./fileDatabase.ts";
import { workbenchFileOwnerId } from "./fileOwner.ts";
import type { WorkbenchOutputReference, WorkbenchSavedReceipt } from "@t3tools/contracts";
import {
  createWorkbenchMaterialStore,
  permitsWorkbenchTaskFiles,
  type WorkbenchTaskFileAccess,
} from "./workbenchMaterials.ts";

/**
 * Formal delivery for the unified result area (spec 04.01 统一结果交付, stories 39–40).
 * A03: completion requires a saved formal result. D06: a save failure keeps the task
 * pending delivery. D07: retry saves the already-generated result — completed steps and
 * approvals are reused. D11: a read failure only affects display.
 */

export const WORKBENCH_DELIVERY_DEFAULT_LIMITS = {
  maxTextChars: 200_000,
  maxSummaryChars: 2_000,
  maxFiles: 20,
} as const;

export type WorkbenchDeliveryLimits = {
  readonly maxTextChars: number;
  readonly maxSummaryChars: number;
  readonly maxFiles: number;
};

export type WorkbenchDeliveryActor =
  | { readonly kind: "workbench-admin"; readonly userId: string }
  | { readonly kind: "unauthenticated" };

export type WorkbenchDeliveryFile = WorkbenchOutputReference;
export type WorkbenchDeliveryReceipt = WorkbenchSavedReceipt;

export type SaveFormalResultInput = {
  readonly projectId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly actor: WorkbenchDeliveryActor;
  readonly summary: string;
  readonly text?: string;
  readonly files: ReadonlyArray<{
    readonly materialId: string;
    readonly name?: string;
    readonly mimeType?: string;
    readonly sizeBytes?: number;
  }>;
  /**
   * Commit seam for the task-state owner (ticket 05): invoked after the formal artifact is
   * persisted so the completion mark commits with the delivery. Retrying a committed delivery
   * re-invokes this once; the callback must be idempotent.
   */
  readonly commit?: (receipt: WorkbenchDeliveryReceipt) => void;
};

export type SaveFormalResultOutcome = {
  readonly receipt: WorkbenchDeliveryReceipt;
  /** Whether the caller's commit seam ran without error for this attempt. */
  readonly committed: boolean;
  readonly commitError?: string;
};

export class WorkbenchDeliveryValidationError extends Error {}

export class WorkbenchDeliveryAccessError extends Error {}

export class WorkbenchDeliveryReadError extends Error {}

const DELIVERY_ID_PREFIX = "wbdlv-";
const DELIVERY_ID_PATTERN = /^wbdlv-[0-9a-f]{32}$/;

export type WorkbenchDeliverySink = {
  readonly writeOnce: (absolutePath: string, content: string) => void;
  readonly readOrFail: (absolutePath: string) => string;
};

function localDiskSink(): WorkbenchDeliverySink {
  return {
    writeOnce: (absolutePath, content) => {
      writeImmutable(absolutePath, new TextEncoder().encode(content));
    },
    readOrFail: (absolutePath) => NodeFS.readFileSync(absolutePath, "utf8"),
  };
}

/** Deterministic per (taskId, attemptId): one submission key maps to one formal delivery. */
export function workbenchDeliveryId(taskId: string, attemptId: string): string {
  const digest = NodeCrypto.createHash("sha256")
    .update(JSON.stringify(["workbench-delivery-v1", taskId, attemptId]))
    .digest("hex")
    .slice(0, 32);
  return `${DELIVERY_ID_PREFIX}${digest}`;
}

export function createWorkbenchDeliveryService(input: {
  readonly storageRoot: string;
  readonly limits?: Partial<WorkbenchDeliveryLimits>;
  readonly sink?: WorkbenchDeliverySink;
  readonly now?: () => Date;
}) {
  const limits: WorkbenchDeliveryLimits = { ...WORKBENCH_DELIVERY_DEFAULT_LIMITS, ...input.limits };
  const root = NodePath.resolve(input.storageRoot);
  const sink = input.sink ?? localDiskSink();
  const now = input.now ?? (() => new Date());
  const database = createFileDatabase(root);
  const materials = createWorkbenchMaterialStore({ storageRoot: root });

  function getById(deliveryId: string): WorkbenchDeliveryReceipt | undefined {
    const row = database
      .open()
      .prepare("SELECT payload FROM deliveries WHERE id = ?")
      .get(deliveryId);
    return row ? (JSON.parse(String(row.payload)) as WorkbenchDeliveryReceipt) : undefined;
  }

  function saveReceipt(
    receipt: WorkbenchDeliveryReceipt,
    actor: WorkbenchDeliveryActor,
  ): WorkbenchDeliveryReceipt {
    database
      .open()
      .prepare(
        "INSERT INTO deliveries VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload WHERE json_extract(deliveries.payload, '$.state') <> 'saved'",
      )
      .run(
        receipt.deliveryId,
        receipt.projectId,
        actor.kind === "workbench-admin" ? workbenchFileOwnerId(actor.userId) : "",
        receipt.taskId,
        receipt.attemptId,
        JSON.stringify(receipt),
      );
    return getById(receipt.deliveryId)!;
  }

  function requireAdmin(actor: WorkbenchDeliveryActor): void {
    // First workbench version: every authenticated user is an admin (spec §1 通用交互约定).
    if (actor.kind !== "workbench-admin" || !actor.userId.trim()) {
      throw new WorkbenchDeliveryAccessError("未授权：需要工作台管理员身份。");
    }
  }

  function validate(input: SaveFormalResultInput): void {
    const summary = input.summary.trim();
    if (summary.length === 0) {
      throw new WorkbenchDeliveryValidationError("结果摘要不能为空。");
    }
    if (summary.length > limits.maxSummaryChars) {
      throw new WorkbenchDeliveryValidationError("结果摘要超过长度上限。");
    }
    if ((input.text?.length ?? 0) > limits.maxTextChars) {
      throw new WorkbenchDeliveryValidationError("结果正文超过长度上限。");
    }
    if (input.files.length > limits.maxFiles) {
      throw new WorkbenchDeliveryValidationError("交付文件数量超过上限。");
    }
    for (const file of input.files) {
      if (!file.materialId.startsWith("wbmat-")) {
        throw new WorkbenchDeliveryValidationError("交付文件必须是工作台材料。");
      }
    }
    // The taskId forms one on-disk path segment, so it must be a safe id.
    if (
      !/^[A-Za-z0-9_-]{1,128}$/.test(input.taskId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(input.projectId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(input.attemptId)
    ) {
      throw new WorkbenchDeliveryValidationError("非法的任务或尝试标识。");
    }
  }

  function artifactPath(taskId: string, deliveryId: string): string {
    const directory = NodePath.resolve(root, "deliveries", taskId);
    const filePath = NodePath.resolve(directory, `${deliveryId}.json`);
    if (!filePath.startsWith(`${directory}${NodePath.sep}`)) {
      throw new WorkbenchDeliveryAccessError("非法的交付路径。");
    }
    return filePath;
  }

  function artifactJson(receipt: WorkbenchDeliveryReceipt): string {
    return JSON.stringify({
      projectId: receipt.projectId,
      deliveryId: receipt.deliveryId,
      taskId: receipt.taskId,
      attemptId: receipt.attemptId,
      summary: receipt.summary,
      text: receipt.text ?? null,
      files: receipt.files,
    });
  }

  function verify(
    receipt: WorkbenchDeliveryReceipt,
    actor: WorkbenchDeliveryActor,
    authorizedTask?: WorkbenchTaskFileAccess,
  ): void {
    requireAdmin(actor);
    if (
      sink.readOrFail(artifactPath(receipt.taskId, receipt.deliveryId)) !== artifactJson(receipt)
    ) {
      throw new WorkbenchDeliveryReadError("正式结果内容不一致。");
    }
    for (const file of receipt.files) {
      const material = materials.readForTask(
        {
          scope: { kind: "project", projectId: receipt.projectId },
          actor,
          taskId: receipt.taskId,
          materialId: file.materialId,
        },
        authorizedTask,
      );
      if (
        file.projectId !== receipt.projectId ||
        file.taskId !== receipt.taskId ||
        material.digest !== file.digest ||
        material.sizeBytes !== file.sizeBytes ||
        material.name !== file.name ||
        material.mimeType !== file.mimeType
      ) {
        throw new WorkbenchDeliveryReadError("正式结果文件不一致。");
      }
    }
  }

  return {
    limits,
    close() {
      database.close();
      materials.close();
    },

    saveFormalResult(
      input: SaveFormalResultInput,
      authorizedTask?: WorkbenchTaskFileAccess,
    ): SaveFormalResultOutcome {
      requireAdmin(input.actor);
      validate(input);
      const deliveryId = workbenchDeliveryId(input.taskId, input.attemptId);
      const taskAuthorized = permitsWorkbenchTaskFiles(
        authorizedTask,
        input.projectId,
        input.taskId,
      );
      const owner = database
        .open()
        .prepare("SELECT owner_id, project_id FROM deliveries WHERE id = ?")
        .get(deliveryId);
      if (
        owner &&
        ((!taskAuthorized &&
          owner.owner_id !==
            (input.actor.kind === "workbench-admin"
              ? workbenchFileOwnerId(input.actor.userId)
              : "")) ||
          owner.project_id !== input.projectId)
      )
        throw new WorkbenchDeliveryAccessError("交付标识冲突。");
      const scope = { kind: "project", projectId: input.projectId } as const;
      const files = input.files.map(({ materialId }): WorkbenchOutputReference => {
        let material;
        try {
          material = materials.readForTask(
            {
              scope,
              actor: input.actor,
              taskId: input.taskId,
              materialId,
            },
            authorizedTask,
          );
        } catch {
          material = materials.read({ scope, actor: input.actor, materialId });
        }
        return {
          projectId: input.projectId,
          taskId: input.taskId,
          materialId,
          name: material.name,
          mimeType: material.mimeType,
          sizeBytes: material.sizeBytes,
          digest: material.digest,
        };
      });
      materials.pin(
        {
          scope,
          actor: input.actor,
          taskId: input.taskId,
          materialIds: files.map((file) => file.materialId),
        },
        authorizedTask,
      );
      const base = {
        projectId: input.projectId,
        deliveryId,
        taskId: input.taskId,
        attemptId: input.attemptId,
        summary: input.summary.trim(),
        files,
        ...(input.text === undefined ? {} : { text: input.text }),
      };
      const existing = database.transaction((connection) => {
        const row = connection
          .prepare("SELECT owner_id FROM deliveries WHERE id = ?")
          .get(deliveryId);
        const known = getById(deliveryId);
        if (
          known &&
          ((!taskAuthorized &&
            row?.owner_id !==
              (input.actor.kind === "workbench-admin"
                ? workbenchFileOwnerId(input.actor.userId)
                : "")) ||
            known.projectId !== input.projectId ||
            artifactJson(known) !== artifactJson({ ...base, state: "pending-delivery" }))
        )
          throw new WorkbenchDeliveryAccessError("交付标识冲突。");
        if (!known) saveReceipt({ ...base, state: "pending-delivery" }, input.actor);
        return known;
      });
      if (existing?.state === "saved") {
        verify(existing, input.actor, authorizedTask);
        // D07: retry only re-saves the generated result; never rewrite, never re-execute.
        if (input.commit) {
          try {
            input.commit(existing);
            return { receipt: existing, committed: true };
          } catch (error) {
            return {
              receipt: existing,
              committed: false,
              commitError: error instanceof Error ? error.message : String(error),
            };
          }
        }
        return { receipt: existing, committed: true };
      }
      let receipt: WorkbenchDeliveryReceipt;
      try {
        const target = artifactPath(input.taskId, deliveryId);
        NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
        const content = artifactJson({ ...base, state: "saved" });
        try {
          sink.writeOnce(target, content);
        } catch (error) {
          let recovered: string;
          try {
            recovered = sink.readOrFail(target);
          } catch {
            throw error;
          }
          if (recovered !== content) throw error;
        }
        verify({ ...base, state: "saved" }, input.actor, authorizedTask);
        receipt = { ...base, state: "saved", savedAt: now().toISOString() };
      } catch (error) {
        // D06: keep the task pending delivery; the staged result is preserved for retry.
        receipt = {
          ...base,
          state: "pending-delivery",
          failureReason: error instanceof Error ? error.message : String(error),
        };
        receipt = saveReceipt(receipt, input.actor);
        if (receipt.state !== "saved") return { receipt, committed: false };
      }
      receipt = saveReceipt(receipt, input.actor);
      try {
        verify(receipt, input.actor, authorizedTask);
      } catch (error) {
        return {
          receipt,
          committed: false,
          commitError: error instanceof Error ? error.message : String(error),
        };
      }
      if (input.commit) {
        try {
          input.commit(receipt);
        } catch (error) {
          return {
            receipt,
            committed: false,
            commitError: error instanceof Error ? error.message : String(error),
          };
        }
      }
      return { receipt, committed: true };
    },

    getReceipt(
      taskId: string,
      actor: WorkbenchDeliveryActor,
      projectId: string,
      authorizedTask?: WorkbenchTaskFileAccess,
    ): WorkbenchDeliveryReceipt | undefined {
      requireAdmin(actor);
      const row = database
        .open()
        .prepare(
          "SELECT payload FROM deliveries WHERE task_id = ? AND project_id = ? AND (owner_id = ? OR ? = 1) ORDER BY rowid DESC LIMIT 1",
        )
        .get(
          taskId,
          projectId,
          actor.kind === "workbench-admin" ? workbenchFileOwnerId(actor.userId) : "",
          permitsWorkbenchTaskFiles(authorizedTask, projectId, taskId) ? 1 : 0,
        );
      return row ? (JSON.parse(String(row.payload)) as WorkbenchDeliveryReceipt) : undefined;
    },

    canMarkCompleted(
      receipt: WorkbenchDeliveryReceipt,
      actor: WorkbenchDeliveryActor,
      authorizedTask?: WorkbenchTaskFileAccess,
    ): boolean {
      const known = getById(receipt.deliveryId);
      if (known?.state !== "saved" || JSON.stringify(known) !== JSON.stringify(receipt))
        return false;
      try {
        verify(known, actor, authorizedTask);
        return true;
      } catch {
        return false;
      }
    },

    readFormalResult(
      input: {
        readonly projectId: string;
        readonly taskId: string;
        readonly actor: WorkbenchDeliveryActor;
      },
      authorizedTask?: WorkbenchTaskFileAccess,
    ): {
      readonly receipt: WorkbenchDeliveryReceipt;
      readonly artifactJson: string;
    } {
      requireAdmin(input.actor);
      const receipt = this.getReceipt(input.taskId, input.actor, input.projectId, authorizedTask);
      if (!receipt || receipt.state !== "saved") {
        throw new WorkbenchDeliveryReadError("尚未取得正式结果。");
      }
      let artifactJson: string;
      try {
        verify(receipt, input.actor, authorizedTask);
        artifactJson = sink.readOrFail(artifactPath(receipt.taskId, receipt.deliveryId));
      } catch (error) {
        // D11: display-only failure; the receipt and completion ownership stay untouched.
        throw new WorkbenchDeliveryReadError(
          error instanceof Error ? error.message : String(error),
        );
      }
      return { receipt, artifactJson };
    },

    listDeliveryIds(
      taskId: string,
      actor: WorkbenchDeliveryActor,
      projectId: string,
    ): ReadonlyArray<string> {
      requireAdmin(actor);
      const ids: string[] = [];
      for (const row of database
        .open()
        .prepare(
          "SELECT payload FROM deliveries WHERE task_id = ? AND project_id = ? AND owner_id = ?",
        )
        .all(
          taskId,
          projectId,
          actor.kind === "workbench-admin" ? workbenchFileOwnerId(actor.userId) : "",
        )) {
        const receipt = JSON.parse(String(row.payload)) as WorkbenchDeliveryReceipt;
        if (receipt.taskId === taskId && DELIVERY_ID_PATTERN.test(receipt.deliveryId)) {
          ids.push(receipt.deliveryId);
        }
      }
      return ids;
    },
  };
}

export type WorkbenchDeliveryService = ReturnType<typeof createWorkbenchDeliveryService>;
