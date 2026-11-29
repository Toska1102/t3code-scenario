import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { ProductShell } from "../product-shell/ProductShell";
import { useWorkbenchIdentity } from "../WorkbenchSession";
import { AgentsMount, CreateTeamDialog, OrganizationMount } from "./ProductDialogs";
import { CapabilityPage } from "./CapabilityPage";
import { ProjectDetail } from "./ProjectDetail";
import { ProjectEditor } from "./ProjectEditor";
import { ProjectList } from "./ProjectList";
import type { ProductMounts } from "./productMounts";
import { parseProductRoute, routeHref } from "./productRoutes";
import { TeamHome } from "./TeamHome";
import { workflowMounts } from "./workflowMounts";
import { rootGoalMounts } from "./rootGoalMounts";
import { ManualTask } from "./ManualTask";
import { browserAgentGateway } from "./agentClient";
import { useResource } from "./useResource";

const defaultMounts: ProductMounts = {};

function subscribeRoute(changed: () => void) {
  let teamId: string | null = window.history.state?.workbenchTeamRange ?? null;
  function onHashChange(event: HashChangeEvent) {
    const from = parseProductRoute(new URL(event.oldURL).hash);
    const to = parseProductRoute(new URL(event.newURL).hash);
    if (window.history.state && "workbenchTeamRange" in window.history.state) {
      teamId = window.history.state.workbenchTeamRange;
    } else {
      if (from.page === "projects" || from.page === "create") teamId = from.teamId;
      else if (from.page === "home" || to.page === "home") teamId = null;
      window.history.replaceState({ ...window.history.state, workbenchTeamRange: teamId }, "");
    }
    changed();
  }
  window.addEventListener("hashchange", onHashChange);
  return () => window.removeEventListener("hashchange", onHashChange);
}

export function ProductApp({ mounts: overrides = defaultMounts }: { mounts?: ProductMounts }) {
  const hash = useSyncExternalStore(subscribeRoute, () => window.location.hash);
  const route = parseProductRoute(hash);
  const identity = useWorkbenchIdentity();
  const [dialog, setDialog] = useState<
    | { page: "agents"; opener: Element | null }
    | { page: "create-team" }
    | { page: "organization"; teamId: string }
  >();
  const agentTrigger = useRef<HTMLElement | null>(null);
  const openAgents = useCallback(() => {
    setDialog({ page: "agents", opener: document.activeElement });
  }, []);
  useLayoutEffect(() => {
    if (dialog?.page === "agents" && dialog.opener instanceof HTMLElement) {
      agentTrigger.current = dialog.opener;
    } else if (!dialog && agentTrigger.current) {
      agentTrigger.current.focus();
      agentTrigger.current = null;
    }
  }, [dialog]);
  function closeAgents() {
    setDialog(undefined);
  }
  const mounts: ProductMounts = {
    ...rootGoalMounts,
    ...workflowMounts(openAgents),
    renderTask: (context) => (
      <ManualTask
        key={JSON.stringify([context.project.id, context.taskId])}
        {...context}
        openAgents={openAgents}
        openOrganization={organization}
      />
    ),
    ...overrides,
  };
  const [revision, setRevision] = useState(0);
  const [agentStatus, setAgentStatus] = useState<string>();
  const agentGateway = overrides.agentGateway ?? browserAgentGateway;
  const loadAgentSummary = useCallback(async () => {
    const summary = await agentGateway.getSnapshot();
    return `${summary.availableCount} / ${summary.totalCount} 可用`;
  }, [agentGateway]);
  const agentSummary = useResource(loadAgentSummary);
  function organization(teamId: string) {
    setDialog({ page: "organization", teamId });
  }
  function changed() {
    setRevision((value) => value + 1);
  }
  const back =
    route.page === "home" || route.page === "projects"
      ? undefined
      : {
          page: "projects" as const,
          teamId:
            route.page === "create"
              ? route.teamId
              : (window.history.state?.workbenchTeamRange ?? null),
        };
  return (
    <ProductShell
      onAgents={openAgents}
      agentStatus={
        agentStatus ??
        (agentSummary.resource.status === "ready" ? agentSummary.resource.value : undefined)
      }
      back={back}
      breadcrumb={route.page === "home" ? undefined : "Agent 团队工作台 / 项目"}
    >
      <div key={`${hash}:${revision}`}>
        {route.page === "home" ? (
          <TeamHome
            onOrganization={organization}
            onCreateTeam={() => setDialog({ page: "create-team" })}
          />
        ) : route.page === "projects" ? (
          <ProjectList teamId={route.teamId} onOrganization={organization} />
        ) : route.page === "create" ? (
          <ProjectEditor teamId={route.teamId} />
        ) : route.page === "settings" ? (
          <ProjectEditor projectId={route.projectId} teamId={null} />
        ) : route.page === "project" ? (
          <ProjectDetail
            projectId={route.projectId}
            mounts={mounts}
            onOrganization={organization}
            onSettings={() => {
              window.location.hash = routeHref({ page: "settings", projectId: route.projectId });
            }}
          />
        ) : route.page === "not-found" ? (
          <main className="product-workspace">
            <h1>页面不存在</h1>
            <a className="product-button" href={routeHref({ page: "home" })}>
              返回团队首页
            </a>
          </main>
        ) : (
          <CapabilityPage route={route} mounts={mounts} identity={identity} />
        )}
      </div>
      {dialog?.page === "organization" && (
        <OrganizationMount
          teamId={dialog.teamId}
          mounts={mounts}
          onClose={() => setDialog(undefined)}
          onSaved={changed}
        />
      )}
      {dialog?.page === "agents" && (
        <AgentsMount mounts={mounts} onClose={closeAgents} onSummary={setAgentStatus} />
      )}
      {dialog?.page === "create-team" && (
        <CreateTeamDialog
          onClose={() => setDialog(undefined)}
          onSaved={() => {
            changed();
            setDialog(undefined);
          }}
        />
      )}
    </ProductShell>
  );
}
