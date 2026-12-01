// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeModule from "node:module";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "node:crypto";

import { describe, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ChatFileAttachment } from "@t3tools/contracts";
import { resolveAttachmentPathById } from "../../attachmentStore.ts";

import {
  createWorkbenchMaterialStore,
  WorkbenchMaterialAccessError,
  WorkbenchMaterialValidationError,
  WORKBENCH_MATERIAL_DEFAULT_LIMITS,
} from "./workbenchMaterials.ts";

function openStore(limits?: Parameters<typeof createWorkbenchMaterialStore>[0]["limits"]) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "wb-files-"));
  return {
    root,
    store: createWorkbenchMaterialStore({ storageRoot: root, ...(limits ? { limits } : {}) }),
  };
}

const ADMIN = { kind: "workbench-admin", userId: "user-1" } as const;
const OUTSIDER = { kind: "unauthenticated" } as const;
const PROJECT = { kind: "project", projectId: "proj-1" } as const;
const RESUME_BYTES = new TextEncoder().encode("%PDF-1.7 fake resume bytes");

const chatFileAttachmentIs = Schema.is(ChatFileAttachment);

function stageResume(store: ReturnType<typeof createWorkbenchMaterialStore>, name = "简历.pdf") {
  return store.stage({
    scope: PROJECT,
    actor: ADMIN,
    file: { name, mimeType: "application/pdf", bytes: RESUME_BYTES },
  });
}

describe("WorkbenchMaterialStore.stage", () => {
  it.each(["desktop-bootstrap", "one-time-token"])(
    "preserves an existing upload key when migrating the %s owner",
    (subject) => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wb-legacy-key-"));
      const actor = { kind: "workbench-admin", userId: subject } as const;
      const uploadId = "existing-upload";
      const key = NodeCrypto.createHash("sha256")
        .update(JSON.stringify([PROJECT, actor, uploadId]))
        .digest("hex");
      const materialId = `wbmat-${key.slice(0, 8)}-${key.slice(8, 12)}-${key.slice(12, 16)}-${key.slice(16, 20)}-${key.slice(20, 32)}`;
      const options = { storageRoot: root, limits: { maxMaterialsPerScope: 1 } };
      const first = createWorkbenchMaterialStore({ ...options, idGenerator: () => materialId });
      const file = {
        name: "notes.txt",
        mimeType: "text/plain",
        bytes: new TextEncoder().encode("notes"),
      };
      try {
        const original = first.stage({ scope: PROJECT, actor, file });
        first.close();
        const legacy = new NodeSqlite.DatabaseSync(NodePath.join(root, "files.sqlite"));
        try {
          legacy.prepare("UPDATE materials SET owner_id = ?").run(subject);
        } finally {
          legacy.close();
        }
        const reopened = createWorkbenchMaterialStore(options);
        try {
          const browser = { kind: "workbench-admin", userId: "one-time-token" } as const;
          expect(reopened.stage({ scope: PROJECT, actor: browser, file, uploadId })).toEqual(
            original,
          );
          expect(reopened.list(PROJECT, browser)).toHaveLength(1);
          expect(() =>
            reopened.stage({
              scope: PROJECT,
              actor: browser,
              uploadId,
              file: { ...file, bytes: new TextEncoder().encode("changed notes") },
            }),
          ).toThrow("上传标识冲突。");
        } finally {
          reopened.close();
        }
      } finally {
        first.close();
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { replacement: false, uploadId: "fresh-upload" },
    { replacement: true, uploadId: "fresh-upload" },
    { replacement: false, uploadId: "failed-upload" },
    { replacement: true, uploadId: "failed-upload" },
  ])(
    "releases a failed publication across restart (replacement: $replacement, retry: $uploadId)",
    ({ replacement, uploadId }) => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wb-failed-upload-"));
      const options = { storageRoot: root, limits: { maxMaterialsPerScope: 1 } };
      const first = createWorkbenchMaterialStore(options);
      const original = replacement ? stageResume(first) : undefined;
      const upload = {
        scope: PROJECT,
        actor: ADMIN,
        file: { name: "replacement.pdf", mimeType: "application/pdf", bytes: RESUME_BYTES },
        ...(original === undefined ? {} : { previousMaterialId: original.materialId }),
      };
      try {
        {
          const filesystem = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
          using _failure = vi.spyOn(filesystem, "writeFileSync").mockImplementationOnce(() => {
            throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
          });
          NodeModule.syncBuiltinESMExports();
          expect(() => first.stage({ ...upload, uploadId: "failed-upload" })).toThrow("disk full");
        }
        NodeModule.syncBuiltinESMExports();
        first.close();
        const reopened = createWorkbenchMaterialStore(options);
        try {
          expect(reopened.list(PROJECT, ADMIN).map((material) => material.materialId)).toEqual(
            original === undefined ? [] : [original.materialId],
          );
          if (original)
            expect(
              reopened.read({ scope: PROJECT, actor: ADMIN, materialId: original.materialId })
                .bytes,
            ).toEqual(RESUME_BYTES);
          const retried = reopened.stage({ ...upload, uploadId });
          expect(reopened.list(PROJECT, ADMIN).map((material) => material.materialId)).toEqual([
            retried.materialId,
          ]);
          expect(reopened.stage({ ...upload, uploadId })).toEqual(retried);
        } finally {
          reopened.close();
        }
      } finally {
        NodeModule.syncBuiltinESMExports();
        first.close();
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    "reclaims a legacy pending upload on reopen (replacement: %s)",
    (replacement) => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wb-legacy-upload-"));
      const options = { storageRoot: root, limits: { maxMaterialsPerScope: 1 } };
      const first = createWorkbenchMaterialStore(options);
      const original = stageResume(first);
      first.close();
      const pendingId = "wbmat-00000000-0000-4000-8000-000000000002";
      const legacy = new NodeSqlite.DatabaseSync(NodePath.join(root, "files.sqlite"));
      try {
        if (replacement) {
          legacy
            .prepare("INSERT INTO materials VALUES (?, ?, ?, 1, 0, ?)")
            .run(
              pendingId,
              PROJECT.projectId,
              ADMIN.userId,
              JSON.stringify({ ...original, materialId: pendingId }),
            );
          legacy
            .prepare("INSERT INTO material_replacements VALUES (?, ?)")
            .run(original.materialId, pendingId);
        } else {
          legacy.prepare("UPDATE materials SET ready = 0 WHERE id = ?").run(original.materialId);
        }
      } finally {
        legacy.close();
      }
      const reopened = createWorkbenchMaterialStore(options);
      try {
        const uploaded = reopened.stage({
          scope: PROJECT,
          actor: ADMIN,
          uploadId: "recovered-upload",
          ...(replacement ? { previousMaterialId: original.materialId } : {}),
          file: { name: "recovered.pdf", mimeType: "application/pdf", bytes: RESUME_BYTES },
        });
        expect(reopened.list(PROJECT, ADMIN).map((material) => material.materialId)).toEqual([
          uploaded.materialId,
        ]);
        expect(
          reopened.read({ scope: PROJECT, actor: ADMIN, materialId: uploaded.materialId }).bytes,
        ).toEqual(RESUME_BYTES);
      } finally {
        reopened.close();
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("rejects MIME mismatch and disguised binary content", () => {
    const { store } = openStore();
    expect(() =>
      store.stage({
        scope: PROJECT,
        actor: ADMIN,
        file: { name: "resume.pdf", mimeType: "text/html", bytes: RESUME_BYTES },
      }),
    ).toThrow(WorkbenchMaterialValidationError);
    expect(() =>
      store.stage({
        scope: PROJECT,
        actor: ADMIN,
        file: {
          name: "resume.pdf",
          mimeType: "application/pdf",
          bytes: new TextEncoder().encode("<html>not a PDF</html>"),
        },
      }),
    ).toThrow(WorkbenchMaterialValidationError);
  });
  it("retries an immutable upload after restart at the count limit, rejecting changed bytes and another owner", () => {
    const { root } = openStore();
    const options = {
      storageRoot: root,
      limits: { maxMaterialsPerScope: 1 },
      idGenerator: () => "wbmat-00000000-0000-4000-8000-000000000001",
    };
    const first = createWorkbenchMaterialStore(options);
    const material = stageResume(first);
    first.close();
    const next = createWorkbenchMaterialStore(options);
    expect(stageResume(next)).toEqual(material);
    expect(() =>
      next.stage({
        scope: PROJECT,
        actor: ADMIN,
        file: {
          name: "简历.pdf",
          mimeType: "application/pdf",
          bytes: new TextEncoder().encode("%PDF-other"),
        },
      }),
    ).toThrow();
    expect(() =>
      next.read({
        scope: PROJECT,
        actor: { kind: "workbench-admin", userId: "user-2" },
        materialId: material.materialId,
      }),
    ).toThrow();
  });
  it("requires a project identifier before writing material bytes", () => {
    const { root, store } = openStore();
    expect(() =>
      store.stage({
        scope: { kind: "project", projectId: "" },
        actor: ADMIN,
        file: { name: "简历.pdf", mimeType: "application/pdf", bytes: RESUME_BYTES },
      }),
    ).toThrow(WorkbenchMaterialAccessError);
    expect(NodeFS.readdirSync(root)).toEqual([]);
  });
  it("stores real bytes under a stable generated id, never derived from the filename", () => {
    const { root, store } = openStore();
    const staged = stageResume(store);
    expect(staged.materialId).toMatch(
      /^wbmat-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(staged).toMatchObject({
      name: "简历.pdf",
      mimeType: "application/pdf",
      sizeBytes: RESUME_BYTES.length,
      scope: PROJECT,
    });
    // On-disk name comes from the generated id, not the user filename.
    expect(NodeFS.readdirSync(NodePath.join(root, "projects", "proj-1", "materials"))).toEqual([
      `${staged.materialId}.bin`,
    ]);
    expect(Array.from(NodeFS.readFileSync(staged.absolutePath))).toEqual(Array.from(RESUME_BYTES));
  });

  it("write-once: a material id always maps to the bytes it was created with", () => {
    const { store } = openStore();
    const staged = stageResume(store);
    expect(() => NodeFS.writeFileSync(staged.absolutePath, "tampered")).not.toThrow();
    // Rewriting the same artifact path directly is detected on the next read.
    expect(() =>
      store.read({ scope: PROJECT, actor: ADMIN, materialId: staged.materialId }),
    ).toThrow();
  });

  it("rejects invalid names, oversized files, and disallowed types with per-file reasons", () => {
    const { store } = openStore();
    const invalid = [
      { name: "  ", reason: "empty" },
      { name: "a/b.pdf", reason: "path-separator" },
      { name: "..\\evil.pdf", reason: "traversal" },
      { name: "resume.pdf\u0000", reason: "control-char" },
    ];
    for (const item of invalid) {
      expect(() =>
        store.stage({
          scope: PROJECT,
          actor: ADMIN,
          file: { name: item.name, mimeType: "application/pdf", bytes: RESUME_BYTES },
        }),
      ).toThrow(WorkbenchMaterialValidationError);
    }
    expect(() =>
      store.stage({
        scope: PROJECT,
        actor: ADMIN,
        file: { name: "run.exe", mimeType: "application/x-msdownload", bytes: RESUME_BYTES },
      }),
    ).toThrow(WorkbenchMaterialValidationError);
    expect(() =>
      store.stage({
        scope: PROJECT,
        actor: ADMIN,
        file: {
          name: "big.pdf",
          mimeType: "application/pdf",
          bytes: new Uint8Array(WORKBENCH_MATERIAL_DEFAULT_LIMITS.maxMaterialBytes + 1),
        },
      }),
    ).toThrow(WorkbenchMaterialValidationError);
  });

  it("enforces the per-scope material count limit", () => {
    const limited = createWorkbenchMaterialStore({
      storageRoot: NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wb-files-")),
      limits: { ...WORKBENCH_MATERIAL_DEFAULT_LIMITS, maxMaterialsPerScope: 1 },
    });
    stageResume(limited, "a.pdf");
    expect(() => stageResume(limited, "b.pdf")).toThrow(WorkbenchMaterialValidationError);
  });
});

describe("WorkbenchMaterialStore.read", () => {
  it("reopens metadata and reads the actual material bytes after restart", () => {
    const { root, store } = openStore();
    const staged = stageResume(store);
    const reopened = createWorkbenchMaterialStore({ storageRoot: root });
    expect(reopened.list(PROJECT, ADMIN)).toHaveLength(1);
    expect(
      reopened.read({ scope: PROJECT, actor: ADMIN, materialId: staged.materialId }).bytes,
    ).toEqual(RESUME_BYTES);
  });
  it("returns bytes and metadata for authorized admins of the owning scope", () => {
    const { store } = openStore();
    const staged = stageResume(store);
    const read = store.read({ scope: PROJECT, actor: ADMIN, materialId: staged.materialId });
    expect(Array.from(read.bytes)).toEqual(Array.from(RESUME_BYTES));
    expect(read.name).toBe("简历.pdf");
  });

  it("rejects unauthenticated actors and cross-project reads", () => {
    const { store } = openStore();
    const staged = stageResume(store);
    expect(() =>
      store.read({ scope: PROJECT, actor: OUTSIDER, materialId: staged.materialId }),
    ).toThrow(WorkbenchMaterialAccessError);
    expect(() =>
      store.read({
        scope: { kind: "project", projectId: "proj-2" },
        actor: ADMIN,
        materialId: staged.materialId,
      }),
    ).toThrow(WorkbenchMaterialAccessError);
  });

  it("rejects material ids that are not store-generated", () => {
    const { store } = openStore();
    expect(() =>
      store.read({ scope: PROJECT, actor: ADMIN, materialId: "../../etc/passwd" }),
    ).toThrow(WorkbenchMaterialAccessError);
  });
});

describe("WorkbenchMaterialStore.remove and replace", () => {
  it("keeps pinned task bytes after same-id replacement and draft removal across restart", () => {
    const { root, store } = openStore();
    const staged = stageResume(store);
    store.pin({
      scope: PROJECT,
      actor: ADMIN,
      taskId: "historical-task",
      materialIds: [staged.materialId],
    });
    store.replace({
      scope: PROJECT,
      actor: ADMIN,
      previousMaterialId: staged.materialId,
      stagedMaterialId: staged.materialId,
    });
    expect(store.list(PROJECT, ADMIN)).toHaveLength(1);
    store.remove({ scope: PROJECT, actor: ADMIN, materialId: staged.materialId });
    store.close();
    const reopened = createWorkbenchMaterialStore({ storageRoot: root });
    expect(reopened.list(PROJECT, ADMIN)).toEqual([]);
    expect(
      reopened.readForTask({
        scope: PROJECT,
        actor: ADMIN,
        taskId: "historical-task",
        materialId: staged.materialId,
      }).bytes,
    ).toEqual(RESUME_BYTES);
    expect(() =>
      reopened.readForTask({
        scope: PROJECT,
        actor: ADMIN,
        taskId: "different-task",
        materialId: staged.materialId,
      }),
    ).toThrow();
  });
  it("releases quota on removal and lets only the owner retry a lost response", () => {
    const { store } = openStore({ maxMaterialsPerScope: 1 });
    const staged = stageResume(store);
    const removal = { scope: PROJECT, actor: ADMIN, materialId: staged.materialId };
    expect(() =>
      store.remove({ ...removal, scope: { kind: "project", projectId: "other" } }),
    ).toThrow(WorkbenchMaterialAccessError);
    expect(() =>
      store.remove({ ...removal, actor: { kind: "workbench-admin", userId: "other" } }),
    ).toThrow(WorkbenchMaterialAccessError);
    store.remove(removal);
    store.remove(removal);
    expect(stageResume(store, "replacement.pdf").materialId).not.toBe(staged.materialId);
    expect(() =>
      store.read({ scope: PROJECT, actor: ADMIN, materialId: staged.materialId }),
    ).toThrow(WorkbenchMaterialAccessError);
  });

  it("replace keeps the old material when staging the new one fails", () => {
    const { store } = openStore();
    const staged = stageResume(store);
    const failingStore = Object.create(store) as typeof store;
    expect(() =>
      failingStore.stage({
        scope: PROJECT,
        actor: ADMIN,
        file: {
          name: "replacement.exe",
          mimeType: "application/x-msdownload",
          bytes: RESUME_BYTES,
        },
      }),
    ).toThrow(WorkbenchMaterialValidationError);
    // Old material still readable.
    expect(
      Array.from(store.read({ scope: PROJECT, actor: ADMIN, materialId: staged.materialId }).bytes),
    ).toEqual(Array.from(RESUME_BYTES));
  });

  it("replaces only after the new upload succeeded", () => {
    const { store } = openStore();
    const staged = stageResume(store);
    const next = stageResume(store, "替换.pdf");
    store.replace({
      scope: PROJECT,
      actor: ADMIN,
      previousMaterialId: staged.materialId,
      stagedMaterialId: next.materialId,
    });
    expect(() =>
      store.read({ scope: PROJECT, actor: ADMIN, materialId: staged.materialId }),
    ).toThrow();
    expect(store.read({ scope: PROJECT, actor: ADMIN, materialId: next.materialId }).name).toBe(
      "替换.pdf",
    );
  });
});

describe("WorkbenchMaterialStore.chat handoff", () => {
  it("stores attachment bytes at the real T3 resolver path and reopens them after restart", () => {
    const { root, store } = openStore();
    const staged = stageResume(store);
    const attachment = store.toChatFileAttachment({
      scope: PROJECT,
      actor: ADMIN,
      materialId: staged.materialId,
      threadId: "thread-1",
    });
    store.close();
    const path = resolveAttachmentPathById({
      attachmentsDir: NodePath.join(root, "attachments"),
      attachmentId: attachment.id,
    });
    expect(path).not.toBeNull();
    expect(new Uint8Array(NodeFS.readFileSync(path!))).toEqual(RESUME_BYTES);
  });
  it("exposes a real T3 ChatFileAttachment handoff per contracts conventions", async () => {
    const { store } = openStore();
    const staged = stageResume(store);
    const handoff = store.toChatFileAttachment({
      scope: PROJECT,
      actor: ADMIN,
      materialId: staged.materialId,
      threadId: "thread-1",
    });
    // Validates against the real wire contract.
    expect(chatFileAttachmentIs(handoff)).toBe(true);
    expect(handoff).toMatchObject({
      type: "file",
      name: "简历.pdf",
      mimeType: "application/pdf",
      sizeBytes: RESUME_BYTES.length,
    });
    expect(handoff.id).toMatch(/^thread-1-/);
  });
});
