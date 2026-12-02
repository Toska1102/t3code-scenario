import type {
  RoleMemory,
  RoleMemoryHistory,
  RoleMemoryRevision,
  SaveRoleMemoryRequest,
} from "@t3tools/contracts/workbenchOrganization";
import { useCallback, useState } from "react";
import { useCopy } from "../../../src/i18n/LanguageProvider";
import { ResourceMessage } from "../../../src/product-shell/ProductShell";
import { GoalMarkdown } from "../../../src/projects/GoalMarkdown";
import { routeHref } from "../../../src/projects/productRoutes";
import { useResource } from "../../../src/projects/useResource";
import { OrganizationTextField } from "./OrganizationTextField.tsx";

type RoleMemoryFieldProps = {
  nodeId: string;
  load: (nodeId: string, signal?: AbortSignal) => Promise<RoleMemory>;
  loadHistory: (
    nodeId: string,
    beforeRevision: number,
    signal: AbortSignal,
  ) => Promise<RoleMemoryHistory>;
  save: (nodeId: string, input: SaveRoleMemoryRequest) => Promise<void>;
  disabled: boolean;
  saving: boolean;
};

function RevisionDetails({ record }: { record: RoleMemoryRevision }) {
  const t = useCopy();
  const { source } = record;
  const label = {
    manual: t("手动编辑", "Manual edit"),
    feedback: t("用户反馈", "User feedback"),
    retrospective: t("任务复盘", "Task retrospective"),
  }[source.kind];
  return (
    <p className="product-muted">
      <span>{t("版本 {version}", "Version {version}", { version: record.revision })}</span>
      {" · "}
      <span>{label}</span>
      {source.kind !== "manual" && (
        <>
          {" · "}
          <a
            href={routeHref({
              page: source.taskKind === "manual" ? "task" : "goal-task",
              projectId: source.projectId,
              taskId: source.taskId,
              ...(source.stepId &&
                source.attempt !== undefined && {
                  destination: { section: "step", stepId: source.stepId, attempt: source.attempt },
                }),
            })}
            target="_blank"
            rel="noreferrer"
          >
            {t("查看来源任务", "View source task")}
          </a>
        </>
      )}
      {" · "}
      <span>
        {t("组织修订 {revision}", "Organization revision {revision}", {
          revision: record.organizationRevision,
        })}
      </span>
      {record.withdrawsRevision !== null && (
        <>
          {" · "}
          <span>
            {t("已撤回版本 {version}", "Withdrew version {version}", {
              version: record.withdrawsRevision,
            })}
          </span>
        </>
      )}
    </p>
  );
}

function MemoryHistoryPage({
  nodeId,
  beforeRevision,
  loadHistory,
}: {
  nodeId: string;
  beforeRevision: number;
  loadHistory: RoleMemoryFieldProps["loadHistory"];
}) {
  const t = useCopy();
  const request = useCallback(
    (signal: AbortSignal) => loadHistory(nodeId, beforeRevision, signal),
    [loadHistory, nodeId, beforeRevision],
  );
  const { resource, retry } = useResource(request);
  const [showEarlier, setShowEarlier] = useState(false);
  if (resource.status !== "ready") return <ResourceMessage resource={resource} retry={retry} />;
  const { revisions, nextCursor } = resource.value;
  return (
    <>
      <ul>
        {revisions.map((record) => (
          <li key={record.revision}>
            <RevisionDetails record={record} />
            {record.content && <GoalMarkdown text={record.content} />}
          </li>
        ))}
      </ul>
      {nextCursor !== null &&
        (showEarlier ? (
          <MemoryHistoryPage
            nodeId={nodeId}
            beforeRevision={nextCursor}
            loadHistory={loadHistory}
          />
        ) : (
          <button className="product-button" type="button" onClick={() => setShowEarlier(true)}>
            {t("加载更早版本", "Load earlier versions")}
          </button>
        ))}
    </>
  );
}

function MemoryHistory({
  nodeId,
  current,
  loadHistory,
}: {
  nodeId: string;
  current: RoleMemoryRevision;
  loadHistory: RoleMemoryFieldProps["loadHistory"];
}) {
  const t = useCopy();
  const [open, setOpen] = useState(false);
  return (
    <>
      <RevisionDetails record={current} />
      {current.revision > 1 && (
        <details onToggle={(event) => setOpen(event.currentTarget.open)}>
          <summary>{t("修订历史", "Revision history")}</summary>
          {open && (
            <MemoryHistoryPage
              nodeId={nodeId}
              beforeRevision={current.revision}
              loadHistory={loadHistory}
            />
          )}
        </details>
      )}
    </>
  );
}

export function RoleMemoryField({
  nodeId,
  load,
  loadHistory,
  save,
  disabled,
  saving,
}: RoleMemoryFieldProps) {
  const request = useCallback((signal: AbortSignal) => load(nodeId, signal), [load, nodeId]);
  const { resource, retry } = useResource(request);
  const current = resource.status === "ready" ? resource.value.current : null;

  async function commit(input: SaveRoleMemoryRequest) {
    await save(nodeId, input);
    retry();
  }

  return (
    <OrganizationTextField
      kind="memory"
      value={current?.content ?? ""}
      revision={current?.revision ?? 0}
      saving={saving}
      disabled={disabled}
      onOpen={retry}
      unavailable={
        resource.status !== "ready" ? (
          <ResourceMessage resource={resource} retry={retry} />
        ) : undefined
      }
      onSave={(request, content) => commit({ ...request, content })}
      details={
        current && <MemoryHistory nodeId={nodeId} current={current} loadHistory={loadHistory} />
      }
      withdrawal={
        current?.content != null
          ? {
              commit: (request) => commit({ ...request, content: null }),
              readLatest: retry,
            }
          : undefined
      }
    />
  );
}
