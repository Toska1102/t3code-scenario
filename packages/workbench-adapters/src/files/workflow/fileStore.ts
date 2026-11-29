// @effect-diagnostics nodeBuiltinImport:off -- This synchronous adapter opens and reopens local project files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  WorkflowDraft,
  WorkflowVersionRecord,
} from "../../../../workbench-contracts/src/workflow/types.ts";
import {
  confirmedDraft,
  revisionConflict,
  sameVersionContent,
  type WorkflowStore,
} from "../../../../workbench-core/src/workflow/store.ts";

interface FileState {
  drafts: WorkflowDraft[];
  versions: WorkflowVersionRecord[];
  submissions: Record<string, string>;
}

export async function createFileWorkflowStore(stateDir: string): Promise<WorkflowStore> {
  NodeFS.mkdirSync(stateDir, { recursive: true });
  const path = NodePath.join(stateDir, "workflows.json");
  const read = (): FileState => {
    if (NodeFS.existsSync(path)) return JSON.parse(NodeFS.readFileSync(path, "utf8")) as FileState;
    const legacy = <Value>(directory: string, extension: string, lines = false): Value[] => {
      const folder = NodePath.join(stateDir, directory);
      if (!NodeFS.existsSync(folder)) return [];
      return NodeFS.readdirSync(folder)
        .filter((name) => name.endsWith(extension))
        .flatMap((name) => {
          const text = NodeFS.readFileSync(NodePath.join(folder, name), "utf8");
          return (lines ? text.split("\n").filter(Boolean) : [text]).map(
            (entry) => JSON.parse(entry) as Value,
          );
        });
    };
    return {
      drafts: legacy("drafts", ".json"),
      versions: legacy("versions", ".jsonl", true),
      submissions: {},
    };
  };
  const write = (state: FileState) => {
    NodeFS.writeFileSync(`${path}.tmp`, JSON.stringify(state), "utf8");
    NodeFS.renameSync(`${path}.tmp`, path);
  };
  const updateDraft = (state: FileState, draft: WorkflowDraft) => {
    state.drafts = state.drafts.filter((entry) => entry.id !== draft.id).concat(draft);
  };
  const append = (state: FileState, record: WorkflowVersionRecord) => {
    if (
      state.versions.some(
        (entry) =>
          entry.workflowId === record.workflowId && entry.versionNumber === record.versionNumber,
      )
    )
      throw new Error("Immutable workflow version already exists");
    state.versions.push(record);
  };
  return {
    createDraft: async (draft, key) => {
      const state = read();
      const previous = key
        ? state.drafts.find((entry) => entry.id === state.submissions[key])
        : undefined;
      if (previous) return previous;
      if (state.drafts.some((entry) => entry.id === draft.id))
        throw new Error("Workflow already exists");
      updateDraft(state, draft);
      if (key) state.submissions[key] = draft.id;
      write(state);
      return draft;
    },
    compareAndSetDraft: async (draft, expected) => {
      const state = read();
      if ((state.drafts.find((entry) => entry.id === draft.id)?.revision ?? null) !== expected)
        return false;
      updateDraft(state, draft);
      write(state);
      return true;
    },
    confirm: async ({ workflowId, expectedRevision, record, draft: submitted }) => {
      const state = read();
      const draft = state.drafts.find((entry) => entry.id === workflowId);
      const previous = state.versions.find(
        (entry) => entry.workflowId === workflowId && entry.draftRevision === expectedRevision,
      );
      if (previous && sameVersionContent(previous, record)) return { ok: true, value: previous };
      if (!draft || draft.revision !== expectedRevision || previous) return revisionConflict();
      const versionNumber =
        Math.max(
          0,
          ...state.versions
            .filter((entry) => entry.workflowId === workflowId)
            .map((entry) => entry.versionNumber),
        ) + 1;
      const version = { ...record, versionNumber };
      append(state, version);
      updateDraft(state, confirmedDraft(submitted, version));
      write(state);
      return { ok: true, value: version };
    },
    saveDraft: async (draft) => {
      const state = read();
      updateDraft(state, draft);
      write(state);
    },
    getDraft: async (id) => read().drafts.find((entry) => entry.id === id) ?? null,
    listDrafts: async () => read().drafts,
    appendVersion: async (record) => {
      const state = read();
      append(state, record);
      write(state);
    },
    getVersion: async (id, version) =>
      read().versions.find((entry) => entry.workflowId === id && entry.versionNumber === version) ??
      null,
    getVersionByDraftRevision: async (id, revision) =>
      read().versions.find(
        (entry) => entry.workflowId === id && entry.draftRevision === revision,
      ) ?? null,
    listVersions: async (id, beforeVersion = Number.MAX_SAFE_INTEGER) =>
      read()
        .versions.filter((entry) => entry.workflowId === id && entry.versionNumber < beforeVersion)
        .slice(-20),
    allVersions: async () => read().versions,
  };
}
