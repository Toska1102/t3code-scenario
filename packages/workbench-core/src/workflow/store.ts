import type {
  WorkflowDraft,
  WorkflowVersionRecord,
  WorkflowResult,
  TeamGraphSnapshot,
} from "../../../workbench-contracts/src/workflow/types.ts";

/**
 * Persistence port shared by the production SQLite adapter and the local
 * preview and test stores.
 */
export interface WorkflowStore {
  createDraft(draft: WorkflowDraft, submissionKey?: string): Promise<WorkflowDraft>;
  compareAndSetDraft(draft: WorkflowDraft, expectedRevision: number | null): Promise<boolean>;
  confirm(command: {
    workflowId: string;
    expectedRevision: number;
    record: Omit<WorkflowVersionRecord, "versionNumber">;
    teamGraph: TeamGraphSnapshot;
    draft: WorkflowDraft;
  }): Promise<WorkflowResult<WorkflowVersionRecord>>;
  saveDraft(draft: WorkflowDraft): Promise<void>;
  getDraft(id: string): Promise<WorkflowDraft | null>;
  /** All drafts, for project catalogs. */
  listDrafts(): Promise<WorkflowDraft[]>;
  appendVersion(record: WorkflowVersionRecord): Promise<void>;
  getVersion(workflowId: string, versionNumber: number): Promise<WorkflowVersionRecord | null>;
  getVersionByDraftRevision(
    workflowId: string,
    revision: number,
  ): Promise<WorkflowVersionRecord | null>;
  listVersions(workflowId: string, beforeVersion?: number): Promise<WorkflowVersionRecord[]>;
  /** All versions across workflows, for project catalogs. */
  allVersions(): Promise<WorkflowVersionRecord[]>;
}

export function createMemoryWorkflowStore(): WorkflowStore {
  const drafts = new Map<string, WorkflowDraft>();
  const versions = new Map<string, WorkflowVersionRecord[]>();
  const submissions = new Map<string, string>();
  return {
    createDraft: async (draft, key) => {
      const previous = key ? submissions.get(key) : undefined;
      if (previous) return structuredClone(drafts.get(previous)!);
      if (drafts.has(draft.id)) throw new Error("Workflow already exists");
      drafts.set(draft.id, structuredClone(draft));
      if (key) submissions.set(key, draft.id);
      return structuredClone(draft);
    },
    compareAndSetDraft: async (draft, expectedRevision) => {
      if ((drafts.get(draft.id)?.revision ?? null) !== expectedRevision) return false;
      drafts.set(draft.id, structuredClone(draft));
      return true;
    },
    confirm: async ({ workflowId, expectedRevision, record, draft: submitted }) => {
      const draft = drafts.get(workflowId);
      if (!draft) return revisionConflict();
      const list = versions.get(workflowId) ?? [];
      const previous = list.find((entry) => entry.draftRevision === expectedRevision);
      if (previous && sameVersionContent(previous, record)) {
        return { ok: true, value: structuredClone(previous) };
      }
      if (draft.revision !== expectedRevision || previous) return revisionConflict();
      const version = { ...record, versionNumber: (list.at(-1)?.versionNumber ?? 0) + 1 };
      list.push(structuredClone(version));
      versions.set(workflowId, list);
      drafts.set(workflowId, confirmedDraft(submitted, version));
      return { ok: true, value: structuredClone(version) };
    },
    saveDraft: async (draft) => {
      drafts.set(draft.id, structuredClone(draft));
    },
    getDraft: async (id) => structuredClone(drafts.get(id) ?? null),
    listDrafts: async () => structuredClone([...drafts.values()]),
    appendVersion: async (record) => {
      const list = versions.get(record.workflowId) ?? [];
      if (list.some((entry) => entry.versionNumber === record.versionNumber))
        throw new Error("Immutable workflow version already exists");
      list.push(structuredClone(record));
      versions.set(record.workflowId, list);
    },
    getVersion: async (workflowId, versionNumber) =>
      structuredClone(
        (versions.get(workflowId) ?? []).find((record) => record.versionNumber === versionNumber) ??
          null,
      ),
    getVersionByDraftRevision: async (workflowId, revision) =>
      structuredClone(
        (versions.get(workflowId) ?? []).find((record) => record.draftRevision === revision) ??
          null,
      ),
    listVersions: async (workflowId, beforeVersion = Number.MAX_SAFE_INTEGER) =>
      structuredClone(
        (versions.get(workflowId) ?? [])
          .filter((record) => record.versionNumber < beforeVersion)
          .slice(-20),
      ),
    allVersions: async () => structuredClone([...versions.values()].flat()),
  };
}

export function revisionConflict(): WorkflowResult<never> {
  return {
    ok: false,
    problems: [
      {
        code: "draft.revision.conflict",
        target: { kind: "workflow" },
        message: "这份草稿已被其他窗口修改，请刷新后重试。",
      },
    ],
  };
}

export function confirmedDraft(draft: WorkflowDraft, record: WorkflowVersionRecord): WorkflowDraft {
  return {
    ...draft,
    revision: draft.revision + 1,
    status: "confirmed",
    baseVersionNumber: record.versionNumber,
    lastConfirmedVersionNumber: record.versionNumber,
    lastConfirmedRevision: draft.revision,
  };
}

export function sameVersionContent(
  first: Omit<WorkflowVersionRecord, "versionNumber">,
  second: Omit<WorkflowVersionRecord, "versionNumber">,
): boolean {
  const content = (record: typeof first) =>
    JSON.stringify([
      record.name,
      record.description,
      record.inputFields,
      record.deliverable,
      record.steps,
      record.memberIds,
    ]);
  return content(first) === content(second);
}
