// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { createWorkbenchMaterialStore } from "./workbenchMaterials.ts";

import {
  WorkbenchDeliveryAccessError,
  WorkbenchDeliveryReadError,
  WORKBENCH_DELIVERY_DEFAULT_LIMITS,
  createWorkbenchDeliveryService,
} from "./workbenchDelivery.ts";

const ADMIN = { kind: "workbench-admin", userId: "user-1" } as const;
const OUTSIDER = { kind: "unauthenticated" } as const;

function openService() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "wb-dlv-"));
  return { root, service: createWorkbenchDeliveryService({ storageRoot: root }) };
}

function saveInput() {
  return {
    projectId: "proj-1",
    taskId: "task-025",
    attemptId: "attempt-1",
    actor: ADMIN,
    summary: "经复核的候选人建议",
    text: "建议进入下一轮：候选人 A、B。",
    files: [],
  };
}

describe("WorkbenchDeliveryService.saveFormalResult", () => {
  it("does not commit when the sink acknowledges without persisting the artifact", () => {
    const { root, service: initial } = openService();
    initial.close();
    const service = createWorkbenchDeliveryService({
      storageRoot: root,
      sink: {
        writeOnce: () => {},
        readOrFail: (path) => NodeFS.readFileSync(path, "utf8"),
      },
    });
    let commits = 0;
    try {
      const outcome = service.saveFormalResult({
        ...saveInput(),
        commit: () => {
          commits += 1;
        },
      });
      expect(outcome.receipt.state).toBe("pending-delivery");
      expect(outcome.committed).toBe(false);
      expect(commits).toBe(0);
    } finally {
      service.close();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a saved reference after its artifact bytes change", () => {
    const { root, service } = openService();
    try {
      const { receipt } = service.saveFormalResult(saveInput());
      NodeFS.writeFileSync(artifactPath0(root), "tampered");
      expect(service.canMarkCompleted(receipt, ADMIN)).toBe(false);
      expect(() =>
        service.readFormalResult({ projectId: "proj-1", taskId: "task-025", actor: ADMIN }),
      ).toThrow(WorkbenchDeliveryReadError);
      let commits = 0;
      expect(() =>
        service.saveFormalResult({
          ...saveInput(),
          commit: () => {
            commits += 1;
          },
        }),
      ).toThrow();
      expect(commits).toBe(0);
    } finally {
      service.close();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
  it("never downgrades a concurrently saved receipt or accepts a forged completion", () => {
    const { root, service } = openService();
    const losing = createWorkbenchDeliveryService({
      storageRoot: root,
      sink: {
        writeOnce: () => {
          service.saveFormalResult(saveInput());
          throw new Error("late failure");
        },
        readOrFail: () => {
          throw new Error("read failed");
        },
      },
    });
    const outcome = losing.saveFormalResult(saveInput());
    expect(outcome.receipt.state).toBe("saved");
    expect(losing.getReceipt("task-025", ADMIN, "proj-1")).toEqual(
      service.getReceipt("task-025", ADMIN, "proj-1"),
    );
    expect(service.canMarkCompleted({ ...outcome.receipt, summary: "forged" }, ADMIN)).toBe(false);
    losing.close();
    service.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  });
  it("pins real output references and never trusts supplied file metadata or another owner", () => {
    const { root, service } = openService();
    const materials = createWorkbenchMaterialStore({ storageRoot: root });
    const file = materials.stage({
      scope: { kind: "project", projectId: "proj-1" },
      actor: ADMIN,
      file: {
        name: "result.txt",
        mimeType: "text/plain",
        bytes: new TextEncoder().encode("approved output"),
      },
    });
    const saved = service.saveFormalResult({
      ...saveInput(),
      files: [{ ...file, name: "forged.exe" }],
    });
    expect(saved.receipt.files[0]).toMatchObject({
      projectId: "proj-1",
      taskId: "task-025",
      name: "result.txt",
      digest: file.digest,
    });
    materials.remove({
      scope: { kind: "project", projectId: "proj-1" },
      actor: ADMIN,
      materialId: file.materialId,
    });
    expect(
      materials.readForTask({
        scope: { kind: "project", projectId: "proj-1" },
        actor: ADMIN,
        taskId: "task-025",
        materialId: file.materialId,
      }).bytes,
    ).toEqual(new TextEncoder().encode("approved output"));
    expect(() =>
      service.saveFormalResult({
        ...saveInput(),
        actor: { kind: "workbench-admin", userId: "user-2" },
      }),
    ).toThrow();
    expect(
      service.getReceipt("task-025", { kind: "workbench-admin", userId: "user-2" }, "proj-1"),
    ).toBeUndefined();
  });
  it("recovers a crash after publishing bytes and rejects a changed retry before committing", () => {
    const { root } = openService();
    const crashed = createWorkbenchDeliveryService({
      storageRoot: root,
      sink: {
        writeOnce: (path, content) => {
          NodeFS.writeFileSync(path, content, { flag: "wx" });
          throw new Error("lost acknowledgement");
        },
        readOrFail: (path) => NodeFS.readFileSync(path, "utf8"),
      },
    });
    crashed.saveFormalResult(saveInput());
    crashed.close();
    const reopened = createWorkbenchDeliveryService({ storageRoot: root });
    let commits = 0;
    const retried = reopened.saveFormalResult({
      ...saveInput(),
      commit: () => {
        commits += 1;
      },
    });
    expect(retried.receipt.state).toBe("saved");
    expect(commits).toBe(1);
    expect(() =>
      reopened.saveFormalResult({
        ...saveInput(),
        text: "different",
        commit: () => {
          commits += 1;
        },
      }),
    ).toThrow();
    expect(commits).toBe(1);
  });
  it("reopens a saved receipt and retries the commit without rewriting the immutable artifact", () => {
    const { root, service } = openService();
    const first = service.saveFormalResult(saveInput());
    const reopened = createWorkbenchDeliveryService({ storageRoot: root });
    expect(reopened.getReceipt("task-025", ADMIN, "proj-1")).toEqual(first.receipt);
    let commits = 0;
    expect(
      reopened.saveFormalResult({
        ...saveInput(),
        commit: () => {
          commits += 1;
        },
      }).committed,
    ).toBe(true);
    expect(commits).toBe(1);
    expect(
      JSON.parse(
        reopened.readFormalResult({ projectId: "proj-1", taskId: "task-025", actor: ADMIN })
          .artifactJson,
      ).text,
    ).toContain("候选人 A");
  });
  it("persists the formal artifact once and returns a saved receipt", () => {
    const { root, service } = openService();
    const { receipt } = service.saveFormalResult(saveInput());
    expect(receipt.state).toBe("saved");
    expect(receipt.deliveryId).toMatch(/^wbdlv-/);
    expect(receipt.savedAt).toBeTruthy();
    const stored = NodeFS.readdirSync(NodePath.join(root, "deliveries", "task-025"));
    expect(stored).toEqual([`${receipt.deliveryId}.json`]);
    const artifact = JSON.parse(NodeFS.readFileSync(storedPath(root, receipt), "utf8")) as {
      summary: string;
      text: string;
      files: unknown[];
    };
    expect(artifact.summary).toBe("经复核的候选人建议");
    expect(artifact.text).toContain("候选人 A");
    expect(artifact.files).toHaveLength(0);
  });

  it("is idempotent per submission key: retrying the same save returns the same receipt without rewriting", () => {
    const { root, service } = openService();
    const first = service.saveFormalResult(saveInput()).receipt;
    const second = service.saveFormalResult(saveInput()).receipt;
    expect(second.deliveryId).toBe(first.deliveryId);
    expect(second.savedAt).toBe(first.savedAt);
    expect(NodeFS.readdirSync(NodePath.join(root, "deliveries", "task-025"))).toHaveLength(1);
  });

  it("different attempts of the same task produce different deliveries", () => {
    const { service } = openService();
    const a = service.saveFormalResult(saveInput()).receipt;
    const b = service.saveFormalResult({ ...saveInput(), attemptId: "attempt-2" }).receipt;
    expect(b.deliveryId).not.toBe(a.deliveryId);
  });

  it("on artifact write failure the receipt stays pending-delivery and commit is not invoked", () => {
    let commits = 0;
    const service = createWorkbenchDeliveryService({
      storageRoot: NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wb-dlv-")),
      sink: {
        writeOnce: () => {
          throw new Error("disk full");
        },
        readOrFail: () => {
          throw new Error("disk full");
        },
      },
    });
    const { receipt, committed } = service.saveFormalResult({
      ...saveInput(),
      commit: () => {
        commits += 1;
      },
    });
    expect(receipt.state).toBe("pending-delivery");
    expect(receipt.failureReason).toContain("disk full");
    expect(committed).toBe(false);
    expect(commits).toBe(0);
    expect(service.canMarkCompleted(receipt, ADMIN)).toBe(false);
  });

  it("retry after failure saves the same generated result without re-executing steps", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wb-dlv-"));
    let failing = true;
    const service = createWorkbenchDeliveryService({
      storageRoot: root,
      sink: {
        writeOnce: (path, content) => {
          if (failing) throw new Error("disk full");
          NodeFS.writeFileSync(path, content, { flag: "wx" });
        },
        readOrFail: (path) => NodeFS.readFileSync(path, "utf8"),
      },
    });
    const pending = service.saveFormalResult(saveInput()).receipt;
    failing = false;
    const retried = service.saveFormalResult(saveInput());
    expect(retried.receipt.deliveryId).toBe(pending.deliveryId);
    expect(retried.receipt.state).toBe("saved");
    expect(retried.committed).toBe(true);
    expect(service.canMarkCompleted(retried.receipt, ADMIN)).toBe(true);
  });

  it("commit failure surfaces as uncommitted while the receipt stays saved; retry re-commits", () => {
    let commits = 0;
    const { service } = openService();
    const first = service.saveFormalResult({
      ...saveInput(),
      commit: () => {
        commits += 1;
        if (commits === 1) throw new Error("task store busy");
      },
    });
    expect(first.receipt.state).toBe("saved");
    expect(first.committed).toBe(false);
    const second = service.saveFormalResult({
      ...saveInput(),
      commit: () => {
        commits += 1;
      },
    });
    expect(second.receipt.deliveryId).toBe(first.receipt.deliveryId);
    expect(second.committed).toBe(true);
    expect(commits).toBe(2);
  });
});

describe("WorkbenchDeliveryService.readFormalResult", () => {
  it("returns the receipt and artifact for authorized admins", () => {
    const { service } = openService();
    service.saveFormalResult(saveInput());
    const read = service.readFormalResult({
      projectId: "proj-1",
      taskId: "task-025",
      actor: ADMIN,
    });
    expect(read.receipt.state).toBe("saved");
    expect((JSON.parse(read.artifactJson) as { summary: string }).summary).toBe(
      "经复核的候选人建议",
    );
  });

  it("rejects unauthenticated actors", () => {
    const { service } = openService();
    service.saveFormalResult(saveInput());
    expect(() =>
      service.readFormalResult({ projectId: "proj-1", taskId: "task-025", actor: OUTSIDER }),
    ).toThrow(WorkbenchDeliveryAccessError);
  });

  it("a read failure only affects display: the saved receipt and completion stay intact", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wb-dlv-"));
    let failing = false;
    const service = createWorkbenchDeliveryService({
      storageRoot: root,
      sink: {
        writeOnce: (path, content) => NodeFS.writeFileSync(path, content, { flag: "wx" }),
        readOrFail: () => {
          if (failing) throw new Error("storage unavailable");
          return NodeFS.readFileSync(artifactPath0(root), "utf8");
        },
      },
    });
    const { receipt } = service.saveFormalResult(saveInput());
    failing = true;
    expect(() =>
      service.readFormalResult({ projectId: "proj-1", taskId: "task-025", actor: ADMIN }),
    ).toThrow(WorkbenchDeliveryReadError);
    expect(service.getReceipt("task-025", ADMIN, "proj-1")?.state).toBe("saved");
    expect(service.canMarkCompleted(receipt, ADMIN)).toBe(false);
    failing = false;
    expect(service.canMarkCompleted(receipt, ADMIN)).toBe(true);
    expect(
      service.readFormalResult({ projectId: "proj-1", taskId: "task-025", actor: ADMIN }).receipt
        .savedAt,
    ).toBe(receipt.savedAt);
  });

  it("only lists store-generated delivery ids", () => {
    const { root, service } = openService();
    service.saveFormalResult(saveInput());
    NodeFS.writeFileSync(NodePath.join(root, "deliveries", "task-025", "junk.json"), "{}");
    expect(service.listDeliveryIds("task-025", ADMIN, "proj-1")).toHaveLength(1);
  });
});

describe("limits", () => {
  it("enforce a maximum size on the formal result text", () => {
    const { service } = openService();
    expect(() =>
      service.saveFormalResult({
        ...saveInput(),
        text: "x".repeat(WORKBENCH_DELIVERY_DEFAULT_LIMITS.maxTextChars + 1),
      }),
    ).toThrow();
  });
});

function storedPath(root: string, receipt: { deliveryId: string }): string {
  return NodePath.join(root, "deliveries", "task-025", `${receipt.deliveryId}.json`);
}

function artifactPath0(root: string): string {
  const dir = NodePath.join(root, "deliveries", "task-025");
  return NodePath.join(dir, NodeFS.readdirSync(dir)[0] ?? "");
}
