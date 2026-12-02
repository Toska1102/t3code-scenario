import { useCallback, useState, type FormEvent } from "react";
import { useCopy } from "../i18n/LanguageProvider";

import { AgentConnectionsDialog } from "../../features/agents";
import { OrganizationDialog } from "../../features/teams/organization";
import { createOrganizationClient } from "../../features/teams/organization/organizationClient";
import { workbenchFetch } from "../http";
import { ProductModal } from "../product-shell/ProductModal";
import { ResourceMessage } from "../product-shell/ProductShell";
import { productClient } from "./productClient";
import { browserAgentGateway } from "./agentClient";
import type { ProductMounts } from "./productMounts";
import { useResource } from "./useResource";

const organizationClient = createOrganizationClient(workbenchFetch);

export function OrganizationMount({
  teamId,
  mounts,
  onClose,
  onSaved,
}: {
  teamId: string;
  mounts: ProductMounts;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useCopy();
  const { loadOrganizationReferences, agentGateway } = mounts;
  const load = useCallback(
    async (signal: AbortSignal) => {
      const stored = await productClient.organization(teamId, signal);
      if (loadOrganizationReferences) {
        return { stored, references: await loadOrganizationReferences(teamId, signal) };
      }
      const [{ people }, catalog] = await Promise.all([
        productClient.organizationPeople(teamId, signal),
        (agentGateway ?? browserAgentGateway).getSnapshot(),
      ]);
      const references = {
        people,
        agentInstances: catalog.instances.map((instance) => ({
          id: instance.instanceId,
          name: instance.displayName,
          available: instance.available,
          provider: instance.provider,
          models: instance.enabled
            ? instance.models
                .filter((model) => model.enabled && model.verified)
                .map((model) => model.id)
            : [],
          preferred: catalog.defaultInstanceId === instance.instanceId,
        })),
        availableModels: [
          ...new Set(
            catalog.instances.flatMap((instance) =>
              instance.models
                .filter((model) => model.enabled && model.verified)
                .map((model) => model.id),
            ),
          ),
        ],
        agentSummary: { available: catalog.availableCount, total: catalog.totalCount },
      };
      return { stored, references };
    },
    [teamId, loadOrganizationReferences, agentGateway],
  );
  const { resource, retry } = useResource(load);
  if (resource.status !== "ready")
    return (
      <ProductModal title={t("组织架构", "Organization")} onClose={onClose}>
        <ResourceMessage resource={resource} retry={retry} />
      </ProductModal>
    );
  return (
    <OrganizationDialog
      team={{ id: teamId, ...resource.value.stored.team }}
      revision={resource.value.stored.revision}
      organization={resource.value.stored.organization}
      {...resource.value.references}
      onClose={onClose}
      onLoadLatest={() => productClient.organization(teamId)}
      onSaveRolePrompt={(nodeId, input) => organizationClient.saveRolePrompt(teamId, nodeId, input)}
      loadRoleMemory={(nodeId, signal) => organizationClient.getRoleMemory(teamId, nodeId, signal)}
      loadRoleMemoryHistory={(nodeId, beforeRevision, signal) =>
        organizationClient.getRoleMemoryHistory(teamId, nodeId, beforeRevision, signal)
      }
      onSaveRoleMemory={(nodeId, input) => organizationClient.saveRoleMemory(teamId, nodeId, input)}
      onSave={async (input) => {
        try {
          const result = await productClient.saveOrganization(teamId, input);
          onSaved();
          return { ok: true, revision: result.revision };
        } catch (error) {
          return {
            ok: false,
            conflict:
              error instanceof Error && "code" in error && error.code === "revision_conflict",
            message:
              error instanceof Error
                ? error.message
                : t("组织保存失败，请重试。", "Could not save the organization. Try again."),
          };
        }
      }}
    />
  );
}

export function AgentsMount({
  mounts,
  onClose,
  onSummary,
}: {
  mounts: ProductMounts;
  onClose: () => void;
  onSummary: (summary: { availableCount: number; totalCount: number }) => void;
}) {
  const t = useCopy();
  const gateway = mounts.agentGateway ?? browserAgentGateway;
  const load = useCallback(async () => {
    const summary = await gateway.getSnapshot();
    onSummary(summary);
    return summary;
  }, [gateway, onSummary]);
  const { resource, retry } = useResource(load);
  if (resource.status !== "ready")
    return (
      <ProductModal title={t("Agent 连接", "Agent connections")} onClose={onClose}>
        <ResourceMessage resource={resource} retry={retry} />
      </ProductModal>
    );
  if (resource.value.totalCount === 0)
    return (
      <ProductModal title={t("Agent 连接", "Agent connections")} onClose={onClose}>
        <p>
          {t(
            "服务器尚未提供 Agent 实例。请在 T3 服务器配置 Provider 后重试。",
            "The server has no agent instances. Configure a provider on the T3 server and try again.",
          )}
        </p>
        <button className="product-button" onClick={retry}>
          {t("重新检测", "Check again")}
        </button>
      </ProductModal>
    );
  return (
    <AgentConnectionsDialog
      gateway={gateway}
      loadImpact={productClient.agentImpact}
      onSummary={onSummary}
      initialSummary={resource.value}
      open
      onClose={onClose}
    />
  );
}

export function CreateTeamDialog({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useCopy();
  // @effect-diagnostics-next-line cryptoRandomUUID:off -- The browser creates one idempotency key per form submission.
  const [requestId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const name = String(data.get("name") ?? "").trim();
    if (!name) return;
    setBusy(true);
    try {
      await productClient.createTeam({
        requestId,
        name,
        description: String(data.get("description") ?? "").trim() || null,
      });
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "团队保存失败，请重试。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <ProductModal
      title={t("新建团队", "New team")}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form onSubmit={save}>
        <fieldset disabled={busy}>
          <label>
            {t("团队名称 *", "Team name *")}
            <input name="name" required autoFocus />
          </label>
          <label>
            {t("团队说明", "Team description")}
            <textarea name="description" />
          </label>
        </fieldset>
        {error && (
          <p className="product-error" role="alert">
            {error}
          </p>
        )}
        <footer className="product-actions">
          <button type="submit" className="product-button product-primary" disabled={busy}>
            {busy ? t("保存中…", "Saving…") : t("保存", "Save")}
          </button>
        </footer>
      </form>
    </ProductModal>
  );
}
