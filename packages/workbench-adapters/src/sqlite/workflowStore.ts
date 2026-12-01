import type * as NodeSqlite from "node:sqlite";
import { isWorkbenchHidden, tombstoneTable } from "./tombstones.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type {
  TeamGraphSnapshot,
  WorkflowDraft,
  WorkflowVersionRecord,
} from "../../../workbench-contracts/src/workflow/types.ts";
import type { StoredOrganization } from "../../../workbench-core/src/teams/organization/SaveOrganization.ts";
import {
  confirmedDraft,
  revisionConflict,
  sameVersionContent,
  type WorkflowStore,
} from "../../../workbench-core/src/workflow/store.ts";

type JsonRow = { snapshot: string };

export class WorkflowScopeError extends Schema.TaggedError<WorkflowScopeError>()(
  "WorkflowScopeError",
  { message: Schema.String },
) {}

export class WorkflowSubmissionConflict extends Schema.TaggedError<WorkflowSubmissionConflict>()(
  "WorkflowSubmissionConflict",
  {},
) {}

export class WorkflowHistoryTooLarge extends Schema.TaggedError<WorkflowHistoryTooLarge>()(
  "WorkflowHistoryTooLarge",
  { message: Schema.String },
) {}

const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// The dispatch transaction's Effect SQL connection must write the version and task together.
export const writeDispatchConfirmation = Effect.fn("WorkflowStore.writeDispatchConfirmation")(
  function* (
    sql: SqlClient.SqlClient,
    projectId: string,
    draft: WorkflowDraft,
    version: WorkflowVersionRecord,
  ) {
    const next = confirmedDraft(draft, version);
    const updated =
      yield* sql`UPDATE workbench_workflow_drafts SET revision = ${next.revision}, snapshot = ${yield* encodeSnapshot(next)} WHERE id = ${draft.id} AND project_id = ${projectId} AND revision = ${draft.revision} RETURNING id`;
    if (!updated.length) return false;
    yield* sql`INSERT INTO workbench_workflow_versions VALUES(${draft.id}, ${version.versionNumber}, ${draft.revision}, ${version.versionId!}, ${yield* encodeSnapshot(version)})`;
    return true;
  },
);

export function readSqliteWorkflowVersion(
  db: NodeSqlite.DatabaseSync,
  projectId: string,
  workflowId: string,
  version: number,
): WorkflowVersionRecord | null {
  const row = db
    .prepare(
      "SELECT v.snapshot FROM workbench_workflow_versions v JOIN workbench_workflow_drafts d ON d.id=v.workflow_id WHERE d.project_id=? AND v.workflow_id=? AND v.version_number=?",
    )
    .get(projectId, workflowId, version) as JsonRow | undefined;
  return row ? (JSON.parse(row.snapshot) as WorkflowVersionRecord) : null;
}

export function openSqliteWorkflowStore(db: NodeSqlite.DatabaseSync, projectId: string) {
  db.exec(`${tombstoneTable};
  CREATE TABLE IF NOT EXISTS workbench_workflow_drafts (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES workbench_projects(id),
    revision INTEGER NOT NULL CHECK(revision > 0), snapshot TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS workbench_workflow_project ON workbench_workflow_drafts(project_id);
  CREATE TABLE IF NOT EXISTS workbench_workflow_submissions (
    project_id TEXT NOT NULL REFERENCES workbench_projects(id), submission_key TEXT NOT NULL,
    workflow_id TEXT NOT NULL REFERENCES workbench_workflow_drafts(id), PRIMARY KEY(project_id,submission_key)
  );
  CREATE TABLE IF NOT EXISTS workbench_workflow_creation_receipts (
    project_id TEXT NOT NULL REFERENCES workbench_projects(id),
    replay_identity TEXT NOT NULL, submission_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
    workflow_id TEXT NOT NULL REFERENCES workbench_workflow_drafts(id),
    PRIMARY KEY(project_id,replay_identity,submission_key)
  );
  CREATE TABLE IF NOT EXISTS workbench_workflow_versions (
    workflow_id TEXT NOT NULL REFERENCES workbench_workflow_drafts(id),
    version_number INTEGER NOT NULL CHECK(version_number > 0),
    draft_revision INTEGER NOT NULL, version_id TEXT NOT NULL UNIQUE, snapshot TEXT NOT NULL,
    PRIMARY KEY(workflow_id,version_number), UNIQUE(workflow_id,draft_revision)
  );
  CREATE TRIGGER IF NOT EXISTS workbench_workflow_version_no_update BEFORE UPDATE ON workbench_workflow_versions
    BEGIN SELECT RAISE(ABORT,'Workflow versions are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS workbench_workflow_version_no_delete BEFORE DELETE ON workbench_workflow_versions
    BEGIN SELECT RAISE(ABORT,'Workflow versions are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS workbench_workflow_owner_no_update BEFORE UPDATE OF project_id,id ON workbench_workflow_drafts
    BEGIN SELECT RAISE(ABORT,'Workflow ownership is immutable'); END;`);

  const requireVisible = () => {
    if (isWorkbenchHidden(db, "project", projectId))
      throw new WorkflowScopeError({ message: "找不到这个项目。" });
  };
  const getDraft = (id: string): WorkflowDraft | null => {
    requireVisible();
    const row = db
      .prepare("SELECT snapshot FROM workbench_workflow_drafts WHERE id=? AND project_id=?")
      .get(id, projectId) as JsonRow | undefined;
    return row ? (JSON.parse(row.snapshot) as WorkflowDraft) : null;
  };
  const getVersion = (id: string, version: number) =>
    readSqliteWorkflowVersion(db, projectId, id, version);
  const context = () => {
    requireVisible();
    const project = db
      .prepare(
        "SELECT id, name, team_id AS teamId, work_directory AS workDirectory FROM workbench_projects WHERE id=?",
      )
      .get(projectId) as
      | { id: string; name: string; teamId: string | null; workDirectory: string | null }
      | undefined;
    if (!project) throw new WorkflowScopeError({ message: "找不到这个项目。" });
    const organizationExists = db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workbench_organization_revisions'",
      )
      .get();
    const row =
      project.teamId && organizationExists
        ? (db
            .prepare(
              "SELECT revision,snapshot FROM workbench_organization_revisions WHERE team_id=? ORDER BY revision DESC LIMIT 1",
            )
            .get(project.teamId) as (JsonRow & { revision: number }) | undefined)
        : undefined;
    const team = project.teamId
      ? (db.prepare("SELECT name FROM workbench_teams WHERE id=?").get(project.teamId) as
          | { name: string }
          | undefined)
      : undefined;
    const stored = row ? (JSON.parse(row.snapshot) as StoredOrganization) : null;
    const teamGraph: TeamGraphSnapshot = {
      teamId: project.teamId ?? "",
      teamName: stored?.team.name ?? team?.name ?? "",
      revision: row?.revision ?? 0,
      nodes:
        stored?.organization.nodes.map((node) => ({
          id: node.id,
          name: node.name,
          type: node.type,
          parents: node.parentIds,
          responsibility: node.responsibility,
          prompt: node.prompt,
          binding: !node.assignee
            ? null
            : node.assignee.kind === "person"
              ? {
                  kind: "human" as const,
                  personName: node.assignee.personId,
                  personId: node.assignee.personId,
                }
              : {
                  kind: "agent" as const,
                  instanceId: node.assignee.instanceId,
                  agentName: node.assignee.instanceId,
                },
          tools: node.tools === null ? "" : node.tools.length ? node.tools.join(", ") : "无工具",
          allowedTools: node.tools,
          tokens: node.tokenLimit ?? Number.MAX_SAFE_INTEGER,
          tokenLimit: node.tokenLimit,
          model: node.models[0] ?? "",
          allowedModels: node.models,
          reviewRules: node.reviewRules
            .filter((rule) => rule.required)
            .map((rule) => ({
              reviewerNodeId: rule.reviewerNodeId,
              taskTypeKeywords: [rule.taskType],
            })),
        })) ?? [],
    };
    return { project, teamGraph };
  };
  const transaction = <Value>(operation: () => Value): Value => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const compareAndSet = (draft: WorkflowDraft, expected: number | null) => {
    context();
    if (expected === null)
      return (
        db
          .prepare(
            "INSERT INTO workbench_workflow_drafts(id,project_id,revision,snapshot) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING",
          )
          .run(draft.id, projectId, draft.revision, JSON.stringify(draft)).changes === 1
      );
    return (
      db
        .prepare(
          "UPDATE workbench_workflow_drafts SET revision=?,snapshot=? WHERE id=? AND project_id=? AND revision=?",
        )
        .run(draft.revision, JSON.stringify(draft), draft.id, projectId, expected).changes === 1
    );
  };
  const insertVersion = (record: WorkflowVersionRecord) => {
    if (!getDraft(record.workflowId))
      throw new WorkflowScopeError({ message: "找不到这份工作流。" });
    db.prepare("INSERT INTO workbench_workflow_versions VALUES(?,?,?,?,?)").run(
      record.workflowId,
      record.versionNumber,
      record.draftRevision ?? record.versionNumber,
      record.versionId ?? `${record.workflowId}/v${record.versionNumber}`,
      JSON.stringify(record),
    );
  };
  const nextVersionNumber = (workflowId: string) => {
    const latest = db
      .prepare(
        "SELECT MAX(version_number) AS versionNumber FROM workbench_workflow_versions WHERE workflow_id=?",
      )
      .get(workflowId) as { versionNumber: number | null };
    return (latest.versionNumber ?? 0) + 1;
  };
  const readVersions = (workflowId?: string, beforeVersion = Number.MAX_SAFE_INTEGER) => {
    if (workflowId !== undefined) {
      const sizes = db
        .prepare(
          "SELECT v.version_number AS versionNumber,length(CAST(v.snapshot AS BLOB)) AS bytes FROM workbench_workflow_versions v JOIN workbench_workflow_drafts d ON d.id=v.workflow_id WHERE d.project_id=? AND d.id=? AND v.version_number<? ORDER BY v.version_number DESC LIMIT 20",
        )
        .all(projectId, workflowId, beforeVersion) as Array<{
        versionNumber: number;
        bytes: number;
      }>;
      const selected: number[] = [];
      let bytes = 0;
      for (const row of sizes) {
        if (bytes + row.bytes > 1024 * 1024) break;
        bytes += row.bytes;
        selected.push(row.versionNumber);
      }
      if (sizes.length && !selected.length)
        throw new WorkflowHistoryTooLarge({
          message: "该版本超过历史列表大小限制，请按版本号单独读取。",
        });
      if (!selected.length) return [];
      return (
        db
          .prepare(
            `SELECT snapshot FROM workbench_workflow_versions WHERE workflow_id=? AND version_number IN (${selected.map(() => "?").join(",")}) ORDER BY version_number`,
          )
          .all(workflowId, ...selected) as JsonRow[]
      ).map((row) => JSON.parse(row.snapshot) as WorkflowVersionRecord);
    }
    const query = `SELECT v.snapshot FROM workbench_workflow_versions v JOIN workbench_workflow_drafts d ON d.id=v.workflow_id WHERE d.project_id=? ${workflowId === undefined ? "" : "AND d.id=?"} ORDER BY v.version_number`;
    return (
      db
        .prepare(query)
        .all(...(workflowId === undefined ? [projectId] : [projectId, workflowId])) as JsonRow[]
    ).map((row) => JSON.parse(row.snapshot) as WorkflowVersionRecord);
  };
  const getVersionByDraftRevision = (workflowId: string, revision: number) => {
    const row = db
      .prepare(
        "SELECT v.snapshot FROM workbench_workflow_versions v JOIN workbench_workflow_drafts d ON d.id=v.workflow_id WHERE d.project_id=? AND v.workflow_id=? AND v.draft_revision=?",
      )
      .get(projectId, workflowId, revision) as JsonRow | undefined;
    return row ? (JSON.parse(row.snapshot) as WorkflowVersionRecord) : null;
  };
  return {
    context,
    nextVersionNumber,
    createDraft: async (draft: WorkflowDraft, key?: string, replayIdentity?: string) =>
      transaction(() => {
        if (key && replayIdentity !== undefined) {
          const fingerprint = JSON.stringify([draft.name, draft.description, draft.materials]);
          const receipt = db
            .prepare(
              "SELECT workflow_id AS id, fingerprint FROM workbench_workflow_creation_receipts WHERE project_id=? AND replay_identity=? AND submission_key=?",
            )
            .get(projectId, replayIdentity, key) as { id: string; fingerprint: string } | undefined;
          if (receipt) {
            if (receipt.fingerprint !== fingerprint) throw new WorkflowSubmissionConflict({});
            return getDraft(receipt.id)!;
          }
          // Legacy receipts cannot be assigned to an authenticated principal.
          const legacy = db
            .prepare(
              "SELECT 1 FROM workbench_workflow_submissions WHERE project_id=? AND submission_key=?",
            )
            .get(projectId, key);
          if (legacy) throw new WorkflowSubmissionConflict({});
          if (!compareAndSet(draft, null))
            throw new WorkflowScopeError({ message: "工作流已存在。" });
          db.prepare("INSERT INTO workbench_workflow_creation_receipts VALUES(?,?,?,?,?)").run(
            projectId,
            replayIdentity,
            key,
            fingerprint,
            draft.id,
          );
          return draft;
        }
        const previous = key
          ? (db
              .prepare(
                "SELECT workflow_id AS id FROM workbench_workflow_submissions WHERE project_id=? AND submission_key=?",
              )
              .get(projectId, key) as { id: string } | undefined)
          : undefined;
        if (previous) return getDraft(previous.id)!;
        if (!compareAndSet(draft, null))
          throw new WorkflowScopeError({ message: "工作流已存在。" });
        if (key)
          db.prepare("INSERT INTO workbench_workflow_submissions VALUES(?,?,?)").run(
            projectId,
            key,
            draft.id,
          );
        return draft;
      }),
    compareAndSetDraft: async (draft, expected) => compareAndSet(draft, expected),
    confirm: async ({ workflowId, expectedRevision, record, teamGraph, draft: submitted }) =>
      transaction(() => {
        const draft = getDraft(workflowId);
        if (!draft) return revisionConflict();
        const previous = getVersionByDraftRevision(workflowId, expectedRevision);
        if (previous && sameVersionContent(previous, record))
          return { ok: true as const, value: previous };
        if (draft.revision !== expectedRevision || previous) return revisionConflict();
        const current = context().teamGraph;
        if (current.teamId !== teamGraph.teamId || current.revision !== teamGraph.revision)
          return {
            ok: false as const,
            problems: [
              {
                code: "organization.revision.conflict" as const,
                target: { kind: "workflow" as const },
                message: "项目团队或组织已更新，请刷新后重新确认。",
              },
            ],
          };
        const versionNumber = nextVersionNumber(workflowId);
        const version = {
          ...record,
          projectId,
          versionNumber,
          versionId: `${workflowId}/v${versionNumber}`,
        };
        insertVersion(version);
        if (!compareAndSet(confirmedDraft(submitted, version), expectedRevision))
          throw new Error("Confirmation CAS failed");
        return { ok: true as const, value: version };
      }),
    saveDraft: async (draft) => {
      const stored = getDraft(draft.id);
      if (!compareAndSet(draft, stored?.revision ?? null))
        throw new WorkflowScopeError({ message: "工作流不属于这个项目。" });
    },
    getDraft: async (id) => getDraft(id),
    listDrafts: async () =>
      (
        db
          .prepare("SELECT snapshot FROM workbench_workflow_drafts WHERE project_id=?")
          .all(projectId) as JsonRow[]
      ).map((row) => JSON.parse(row.snapshot) as WorkflowDraft),
    appendVersion: async (record) => insertVersion(record),
    getVersion: async (id, version) => getVersion(id, version),
    getVersionByDraftRevision: async (id, revision) => getVersionByDraftRevision(id, revision),
    listVersions: async (id, before) => readVersions(id, before),
    allVersions: async () => readVersions(),
  } satisfies WorkflowStore & {
    context: typeof context;
    nextVersionNumber: typeof nextVersionNumber;
  };
}
