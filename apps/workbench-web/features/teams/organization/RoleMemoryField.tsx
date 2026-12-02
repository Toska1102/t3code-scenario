import type {
  RoleMemory,
  RoleMemoryRevision,
  SaveRoleMemoryRequest,
} from "@t3tools/contracts/workbenchOrganization";
import { useCallback, useState } from "react";
import { useCopy } from "../../../src/i18n/LanguageProvider";
import { ResourceMessage } from "../../../src/product-shell/ProductShell";
import { GoalMarkdown } from "../../../src/projects/GoalMarkdown";
import { useResource } from "../../../src/projects/useResource";
import { OrganizationTextField } from "./OrganizationTextField.tsx";

type RoleMemoryFieldProps = {
  nodeId: string;
  load: (nodeId: string, signal?: AbortSignal) => Promise<RoleMemory>;
  save: (nodeId: string, input: SaveRoleMemoryRequest) => Promise<RoleMemory>;
  disabled: boolean;
  saving: boolean;
};

function RevisionDetails({ record }: { record: RoleMemoryRevision }) {
  const t = useCopy();
  const source = { manual: t("手动编辑", "Manual edit") }[record.source.kind];
  return (
    <p className="product-muted">
      <span>{t("版本 {version}", "Version {version}", { version: record.revision })}</span>
      {" · "}
      <span>{source}</span>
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

function MemoryHistory({ memory }: { memory: RoleMemory }) {
  const t = useCopy();
  const [open, setOpen] = useState(false);
  const [current, ...history] = memory.revisions;
  if (!current) return null;
  return (
    <>
      <RevisionDetails record={current} />
      {history.length > 0 && (
        <details onToggle={(event) => setOpen(event.currentTarget.open)}>
          <summary>{t("修订历史", "Revision history")}</summary>
          {open && (
            <ul>
              {history.map((record) => (
                <li key={record.revision}>
                  <RevisionDetails record={record} />
                  {record.content && <GoalMarkdown text={record.content} />}
                </li>
              ))}
            </ul>
          )}
        </details>
      )}
    </>
  );
}

export function RoleMemoryField({ nodeId, load, save, disabled, saving }: RoleMemoryFieldProps) {
  const t = useCopy();
  const request = useCallback((signal: AbortSignal) => load(nodeId, signal), [load, nodeId]);
  const { resource, retry } = useResource(request);
  const [edited, setEdited] = useState<RoleMemory>();
  const memory = edited ?? (resource.status === "ready" ? resource.value : undefined);
  if (!memory) {
    return (
      <section className="organization-prompt">
        <div className="product-title-row">
          <h3>{t("岗位记忆", "Role memory")}</h3>
        </div>
        <ResourceMessage resource={resource} retry={retry} />
      </section>
    );
  }
  const current = memory.revisions[0];

  async function commit(input: SaveRoleMemoryRequest) {
    setEdited(await save(nodeId, input));
  }

  return (
    <OrganizationTextField
      kind="memory"
      value={current?.content ?? ""}
      revision={current?.revision ?? 0}
      saving={saving}
      disabled={disabled}
      onSave={(request, content) => commit({ ...request, content })}
      details={<MemoryHistory memory={memory} />}
      withdrawal={
        current?.content != null
          ? {
              commit: (request) => commit({ ...request, content: null }),
              readLatest: async () => setEdited(await load(nodeId)),
            }
          : undefined
      }
    />
  );
}
