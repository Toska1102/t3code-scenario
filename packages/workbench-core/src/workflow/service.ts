import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import type {
  TeamGraphSnapshot,
  WorkflowDraft,
  WorkflowResult,
  WorkflowVersionRecord,
} from "../../../workbench-contracts/src/workflow/types.ts";
import { parseGeneratedSteps, type WorkflowGenerator } from "./generator.ts";
import { coveragePreview } from "./members.ts";
import { confirmProblems } from "./validation.ts";
import { revisionConflict, sameVersionContent, type WorkflowStore } from "./store.ts";

export interface WorkflowServicePorts {
  store: WorkflowStore;
  /** Current organization revision; confirm always validates against what this returns (D02 seam). */
  currentTeamGraph: () => Promise<TeamGraphSnapshot>;
  newId: (prefix: string) => string;
  now: () => string;
  actor: () => string;
  generator?: WorkflowGenerator;
}

export type WorkflowService = ReturnType<typeof createWorkflowService>;

export interface NewDraftInput {
  name?: string;
  description?: string;
  inputFields?: WorkflowDraft["inputFields"];
  deliverable?: string;
  memberIds?: string[];
  /** 本次材料 registered at creation (story 17); the first dispatch may reuse them. */
  materials?: NonNullable<WorkflowDraft["materials"]>;
  baseVersionNumber?: number | null;
}

export function workflowVersionContent(
  draft: WorkflowDraft,
  graph: TeamGraphSnapshot,
  confirmedAt: string,
  confirmedBy: string,
): Omit<WorkflowVersionRecord, "versionNumber"> {
  return {
    workflowId: draft.id,
    draftRevision: draft.revision,
    teamGraph: graph,
    memberIds: draft.memberIds,
    name: draft.name,
    description: draft.description,
    inputFields: draft.inputFields,
    deliverable: draft.deliverable,
    steps: draft.steps,
    confirmedAt,
    confirmedBy,
  };
}

export function createWorkflowService(ports: WorkflowServicePorts) {
  const { store, newId, now, actor } = ports;

  async function createDraft(
    input: NewDraftInput = {},
    submissionKey?: string,
  ): Promise<WorkflowDraft> {
    const draft: WorkflowDraft = {
      id: newId("wf"),
      revision: 1,
      name: input.name ?? "",
      description: input.description ?? "",
      status: "draft",
      inputFields: input.inputFields ?? [],
      deliverable: input.deliverable ?? "",
      memberIds: input.memberIds ?? [],
      steps: [],
      materials: input.materials ?? [],
      baseVersionNumber: input.baseVersionNumber ?? null,
      lastConfirmedVersionNumber: null,
      lastConfirmedRevision: null,
    };
    return store.createDraft(draft, submissionKey);
  }

  async function loadDraft(id: string): Promise<WorkflowDraft | null> {
    return store.getDraft(id);
  }

  /** Always saveable, even incomplete (story 26). Rejects stale revisions. */
  async function saveDraft(draft: WorkflowDraft): Promise<WorkflowResult<WorkflowDraft>> {
    const stored = await store.getDraft(draft.id);
    if (!stored && draft.revision !== 1) return revisionConflict();
    const next: WorkflowDraft = {
      ...draft,
      revision: draft.revision + 1,
      status: "draft",
      baseVersionNumber: stored?.baseVersionNumber ?? null,
      lastConfirmedVersionNumber: stored?.lastConfirmedVersionNumber ?? null,
      lastConfirmedRevision: stored?.lastConfirmedRevision ?? null,
    };
    if (stored && draft.revision !== stored.revision) {
      return Equal.equals(stored, next) ? { ok: true, value: stored } : revisionConflict();
    }
    if (!(await store.compareAndSetDraft(next, stored?.revision ?? null))) {
      const current = await store.getDraft(draft.id);
      return current && Equal.equals(current, next)
        ? { ok: true, value: current }
        : revisionConflict();
    }
    return { ok: true, value: next };
  }

  async function listHistory(
    workflowId: string,
    beforeVersion?: number,
  ): Promise<WorkflowVersionRecord[]> {
    const versions = await store.listVersions(workflowId, beforeVersion);
    return [...versions].sort((a, b) => a.versionNumber - b.versionNumber);
  }

  /**
   * 只确认工作流 (story 26): validation gates only — organization, structure,
   * inputs/outputs, members and review rules. Agent health, dispatch
   * materials and working directories never participate (D01), and nothing
   * here starts an execution.
   */
  async function confirmDraft(
    workflowId: string,
    expectedRevision?: number,
    submitted?: WorkflowDraft,
  ): Promise<WorkflowResult<WorkflowVersionRecord>> {
    const stored = await store.getDraft(workflowId);
    const draft = submitted ?? stored;
    if (!draft) {
      return {
        ok: false,
        problems: [
          { code: "draft.notFound", target: { kind: "workflow" }, message: "找不到这份草稿。" },
        ],
      };
    }
    if (
      !stored ||
      draft.id !== workflowId ||
      (expectedRevision !== undefined && draft.revision !== expectedRevision)
    )
      return revisionConflict();
    // Idempotent retry of the same submission returns the same version.
    if (
      stored.status === "confirmed" &&
      stored.lastConfirmedVersionNumber !== null &&
      (expectedRevision === undefined ||
        expectedRevision === stored.revision ||
        expectedRevision === stored.lastConfirmedRevision)
    ) {
      const existing = await store.getVersion(workflowId, stored.lastConfirmedVersionNumber);
      if (existing && (!submitted || sameVersionContent(existing, { ...existing, ...submitted })))
        return { ok: true, value: existing };
    }
    if (submitted) {
      const previous = await store.getVersionByDraftRevision(workflowId, draft.revision);
      if (previous) {
        return sameVersionContent(previous, { ...previous, ...submitted })
          ? { ok: true, value: previous }
          : revisionConflict();
      }
    }
    if (stored.revision !== draft.revision) return revisionConflict();
    const graph = await ports.currentTeamGraph();
    const problems = confirmProblems(draft, graph);
    if (problems.length) return { ok: false, problems };
    const record = workflowVersionContent(draft, graph, now(), actor());
    return store.confirm({
      workflowId,
      expectedRevision: draft.revision,
      record,
      teamGraph: graph,
      draft,
    });
  }

  /** 编辑流程 (story 27): an editable revision draft from a confirmed version. */
  async function startRevision(
    workflowId: string,
    versionNumber: number,
    expectedRevision?: number,
  ): Promise<WorkflowDraft> {
    const record = await store.getVersion(workflowId, versionNumber);
    if (!record) throw new Error(`未找到「${workflowId}」的版本 v${versionNumber}`);
    const stored = await store.getDraft(workflowId);
    if (expectedRevision !== undefined && stored?.revision !== expectedRevision)
      throw new WorkflowRevisionConflict({ message: "这份草稿已被其他窗口修改，请刷新后重试。" });
    const draft: WorkflowDraft = {
      id: workflowId,
      revision: stored ? stored.revision + 1 : 1,
      name: record.name,
      description: record.description,
      status: "draft",
      inputFields: record.inputFields,
      deliverable: record.deliverable,
      memberIds: record.memberIds ?? [...new Set(record.steps.map((step) => step.ownerId))],
      steps: record.steps,
      baseVersionNumber: versionNumber,
      lastConfirmedVersionNumber: null,
      lastConfirmedRevision: null,
    };
    if (!(await store.compareAndSetDraft(draft, stored?.revision ?? null)))
      throw new WorkflowRevisionConflict({ message: "这份草稿已被其他窗口修改，请刷新后重试。" });
    return draft;
  }

  /**
   * 重新生成草稿 (story 23). Generator output is untrusted data: it is parsed
   * and validated before it touches the draft, and a failure keeps the last
   * draft intact. Generated source is never executed.
   */
  async function generateSteps(
    workflowId: string,
    expectedRevision?: number,
    submitted?: WorkflowDraft,
    signal?: AbortSignal,
  ): Promise<WorkflowResult<string[]>> {
    signal?.throwIfAborted();
    const generator = ports.generator;
    if (!generator) {
      return {
        ok: false,
        problems: [
          {
            code: "generator.unavailable",
            target: { kind: "workflow" },
            message: "未接入项目助手生成器。",
          },
        ],
      };
    }
    const stored = await store.getDraft(workflowId);
    const draft = submitted ?? stored;
    if (!draft) {
      return {
        ok: false,
        problems: [
          { code: "draft.notFound", target: { kind: "workflow" }, message: "找不到这份草稿。" },
        ],
      };
    }
    const graph = await ports.currentTeamGraph();
    if (
      !stored ||
      draft.id !== workflowId ||
      stored.revision !== draft.revision ||
      (expectedRevision !== undefined && draft.revision !== expectedRevision)
    )
      return revisionConflict();
    const coverage = coveragePreview(graph, draft.memberIds, draft.name);
    const scopedGraph = {
      ...graph,
      nodes: graph.nodes.filter((node) => coverage.candidateIds.includes(node.id)),
    };
    const scopedCoverage = coveragePreview(scopedGraph, draft.memberIds, draft.name);
    let raw: unknown;
    try {
      raw = await generator.generate({
        draft,
        teamGraph: scopedGraph,
        coverage: scopedCoverage,
        ...(signal ? { signal } : {}),
      });
    } catch {
      signal?.throwIfAborted();
      return {
        ok: false,
        problems: [
          {
            code: "generator.failed",
            target: { kind: "workflow" },
            message: "项目助手生成失败，请重试；草稿未改动。",
          },
        ],
      };
    }
    signal?.throwIfAborted();
    const parsed = parseGeneratedSteps(raw, draft, scopedGraph);
    if (!parsed.ok) return parsed;
    if (
      !(await store.compareAndSetDraft(
        {
          ...draft,
          status: "draft",
          baseVersionNumber: stored.baseVersionNumber,
          lastConfirmedRevision: stored.lastConfirmedRevision,
          lastConfirmedVersionNumber: stored.lastConfirmedVersionNumber,
          revision: draft.revision + 1,
          steps: parsed.value,
        },
        draft.revision,
      ))
    )
      return revisionConflict();
    return { ok: true, value: parsed.value.map((step) => step.id) };
  }

  return {
    createDraft,
    loadDraft,
    saveDraft,
    confirmDraft,
    startRevision,
    generateSteps,
    listHistory,
  };
}

export class WorkflowRevisionConflict extends Schema.TaggedError<WorkflowRevisionConflict>()(
  "WorkflowRevisionConflict",
  { message: Schema.String },
) {}
