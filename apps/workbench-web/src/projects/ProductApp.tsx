import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { ProductShell } from "../product-shell/ProductShell";
import { useCopy } from "../i18n/LanguageProvider";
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
  const t = useCopy();
  const hash = useSyncExternalStore(subscribeRoute, () => window.location.hash);
  const route = parseProductRoute(hash);
  const [location, setLocation] = useState<{
    hash: string;
    background: { hash: string; opener: Element | null } | undefined;
  }>({ hash, background: undefined });
  if (location.hash !== hash) {
    const previous = parseProductRoute(location.hash);
    setLocation({
      hash,
      background:
        route.page === "dispatch" && previous.page !== "dispatch"
          ? "projectId" in previous && previous.projectId === route.projectId
            ? { hash: location.hash, opener: document.activeElement }
            : undefined
          : route.page === "dispatch" || hash === location.background?.hash
            ? location.background
            : undefined,
    });
  }
  const contentHash =
    route.page === "dispatch"
      ? (location.background?.hash ?? routeHref({ page: "project", projectId: route.projectId }))
      : hash;
  const contentRoute = parseProductRoute(contentHash);
  useLayoutEffect(() => {
    const background = location.background;
    if (
      route.page !== "dispatch" &&
      hash === background?.hash &&
      background.opener instanceof HTMLElement &&
      background.opener.isConnected
    )
      background.opener.focus();
  }, [hash, route.page, location.background]);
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
    ...workflowMounts(openAgents, organization),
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
  const [agentStatus, setAgentStatus] = useState<{ availableCount: number; totalCount: number }>();
  const agentGateway = overrides.agentGateway ?? browserAgentGateway;
  const loadAgentSummary = useCallback(() => agentGateway.getSnapshot(), [agentGateway]);
  const agentSummary = useResource(loadAgentSummary);
  const summary =
    agentStatus ??
    (agentSummary.resource.status === "ready" ? agentSummary.resource.value : undefined);
  function organization(teamId: string) {
    setDialog({ page: "organization", teamId });
  }
  function changed() {
    setRevision((value) => value + 1);
  }
  const back =
    route.page === "home" || route.page === "projects"
      ? undefined
      : contentRoute.page === "workflow"
        ? {
            page: "project" as const,
            projectId: contentRoute.projectId,
            workflowSelection: { id: contentRoute.workflowId, version: contentRoute.version },
          }
        : contentRoute.page === "task" || contentRoute.page === "goal-task"
          ? { page: "project" as const, projectId: contentRoute.projectId }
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
        summary &&
        t("{available} / {total} 可用", "{available} / {total} available", {
          available: summary.availableCount,
          total: summary.totalCount,
        })
      }
      back={back}
      breadcrumb={
        route.page === "home"
          ? undefined
          : t("Agent 团队工作台 / 项目", "Agent Team Workbench / Projects")
      }
    >
      <div key={`${contentHash}:${revision}`}>
        {contentRoute.page === "home" ? (
          <TeamHome
            onOrganization={organization}
            onCreateTeam={() => setDialog({ page: "create-team" })}
          />
        ) : contentRoute.page === "projects" ? (
          <ProjectList teamId={contentRoute.teamId} onOrganization={organization} />
        ) : contentRoute.page === "create" ? (
          <ProjectEditor teamId={contentRoute.teamId} />
        ) : contentRoute.page === "settings" ? (
          <ProjectEditor projectId={contentRoute.projectId} teamId={null} />
        ) : contentRoute.page === "project" ? (
          <ProjectDetail
            projectId={contentRoute.projectId}
            {...(contentRoute.workflowSelection
              ? { workflowSelection: contentRoute.workflowSelection }
              : {})}
            mounts={mounts}
            onOrganization={organization}
            onSettings={() => {
              window.location.hash = routeHref({
                page: "settings",
                projectId: contentRoute.projectId,
              });
            }}
          />
        ) : contentRoute.page === "not-found" ? (
          <main className="product-workspace">
            <h1>{t("页面不存在", "Page not found")}</h1>
            <a className="product-button" href={routeHref({ page: "home" })}>
              {t("返回团队首页", "Back to team home")}
            </a>
          </main>
        ) : (
          <CapabilityPage route={contentRoute} mounts={mounts} identity={identity} />
        )}
      </div>
      {route.page === "dispatch" && (
        <CapabilityPage
          route={route}
          mounts={mounts}
          identity={identity}
          onClose={() => {
            window.location.hash =
              location.background?.hash ??
              (route.version === "draft" ? routeHref({ ...route, page: "workflow" }) : contentHash);
          }}
        />
      )}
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
