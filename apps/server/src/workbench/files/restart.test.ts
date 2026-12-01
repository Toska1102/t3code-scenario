// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

describe("durable workbench files across separate processes", () => {
  it("reopens pinned bytes, a verified receipt and real chat attachments without process memory", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wb-restart-"));
    const setup = `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import { createWorkbenchMaterialStore } from ${JSON.stringify(new URL("./workbenchMaterials.ts", import.meta.url).href)};
      import { createWorkbenchDeliveryService } from ${JSON.stringify(new URL("./workbenchDelivery.ts", import.meta.url).href)};
      import { resolveAttachmentPathById } from ${JSON.stringify(new URL("../../attachmentStore.ts", import.meta.url).href)};
      const root = ${JSON.stringify(root)};
      const actor = { kind: "workbench-admin", userId: "owner" };
      const scope = { kind: "project", projectId: "project" };
      const materials = createWorkbenchMaterialStore({ storageRoot: root });
      const delivery = createWorkbenchDeliveryService({ storageRoot: root });
    `;
    const run = (source: string) => {
      const child = NodeChildProcess.spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--input-type=module", "-e", setup + source],
        { encoding: "utf8", timeout: 30_000 },
      );
      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr).toBe(0);
      return JSON.parse(child.stdout) as {
        materialId: string;
        attachmentId: string;
        deliveryId: string;
      };
    };
    try {
      const first = run(`
        const material = materials.stage({ scope, actor, file: { name: "input.txt", mimeType: "text/plain", bytes: new TextEncoder().encode("real durable content") } });
        materials.pin({ scope, actor, taskId: "task", materialIds: [material.materialId] });
        const attachment = materials.toChatFileAttachment({ scope, actor, taskId: "task", materialId: material.materialId, threadId: "thread" });
        const saved = delivery.saveFormalResult({ projectId: "project", taskId: "task", attemptId: "attempt", actor, summary: "done", text: "formal result", files: [material] });
        assert.equal(saved.receipt.state, "saved");
        materials.remove({ scope, actor, materialId: material.materialId });
        console.log(JSON.stringify({ materialId: material.materialId, attachmentId: attachment.id, deliveryId: saved.receipt.deliveryId }));
        materials.close(); delivery.close();
      `);
      const second = run(`
        const reference = ${JSON.stringify(first)};
        assert.equal(materials.list(scope, actor).length, 0);
        const read = materials.readForTask({ scope, actor, taskId: "task", materialId: reference.materialId });
        assert.equal(new TextDecoder().decode(read.bytes), "real durable content");
        const attachment = materials.toChatFileAttachment({ scope, actor, taskId: "task", materialId: reference.materialId, threadId: "thread" });
        assert.equal(attachment.id, reference.attachmentId);
        assert.equal(fs.readFileSync(resolveAttachmentPathById({ attachmentsDir: root + "/attachments", attachmentId: attachment.id }), "utf8"), "real durable content");
        const result = delivery.readFormalResult({ projectId: "project", taskId: "task", actor });
        assert.equal(result.receipt.deliveryId, reference.deliveryId);
        assert.equal(delivery.canMarkCompleted(result.receipt, actor), true);
        assert.equal(JSON.parse(result.artifactJson).text, "formal result");
        assert.throws(() => materials.readForTask({ scope, actor: { kind: "workbench-admin", userId: "other" }, taskId: "task", materialId: reference.materialId }));
        console.log(JSON.stringify(reference));
        materials.close(); delivery.close();
      `);
      expect(second).toEqual(first);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
