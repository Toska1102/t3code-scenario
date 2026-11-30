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
import { parseProductRoute, routeHref, type ProjectScope } from "./productRoutes";
import { TeamHome } from "./TeamHome";
import { workflowMounts } from "./workflowMounts";
import { rootGoalMounts } from "./rootGoalMounts";
import { ManualTask } from "./ManualTask";
import { RootGoalTask } from "./RootGoalTask";
import { browserAgentGateway } from "./agentClient";
import { useResource } from "./useResource";

const defaultMounts: ProductMounts = {};

function subscribeRoute(changed: () => void) {
  const initialRoute = parseProductRoute(window.location.hash);
  let scope: ProjectScope = (initialRoute.page === "project"
    ? initialRoute.sourceScope
    : undefined) ??
    window.history.state?.workbenchProjectScope ?? { teamId: null };
  function onHashChange(event: HashChangeEvent) {
    const from = parseProductRoute(new URL(event.oldURL).hash);
    const to = parseProductRoute(new URL(event.newURL).hash);
    if (window.history.state?.workbenchProjectScope) {
      scope = window.history.state.workbenchProjectScope;
    } else {
      if (to.page === "project" && to.sourceScope) scope = to.sourceScope;
      else if (from.page === "projects" || from.page === "create") {
        const { page: _, ...sourceScope } = from;
        scope = sourceScope;
      } else if (from.page === "project" && from.sourceScope) scope = from.sourceScope;
      else if (from.page === "home" || to.page === "home") scope = { teamId: null };
      window.history.replaceState({ ...window.history.state, workbenchProjectScope: scope }, "");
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
    | { page: "organization"; teamId: string; opener: Element | null }
  >();
  const dialogTrigger = useRef<HTMLElement | null>(null);
  const openAgents = useCallback(() => {
    setDialog({ page: "agents", opener: document.activeElement });
  }, [setDialog]);
  useLayoutEffect(() => {
    if (dialog && "opener" in dialog && dialog.opener instanceof HTMLElement) {
      dialogTrigger.current = dialog.opener;
    } else if (!dialog && dialogTrigger.current) {
      dialogTrigger.current.focus({ preventScroll: true });
      dialogTrigger.current = null;
    }
  }, [dialog]);
  function closeAgents() {
    setDialog(undefined);
  }
  const mounts: ProductMounts = {
    ...rootGoalMounts,
    ...workflowMounts(openAgents, organization),
    renderGoalTask: (context) => (
      <RootGoalTask
        key={JSON.stringify([context.project.id, context.taskId])}
        {...context}
        openAgents={openAgents}
        openOrganization={organization}
        loadProjectActivity={overrides.loadProjectActivity}
      />
    ),
    renderTask: (context) => (
      <ManualTask
        key={JSON.stringify([context.project.id, context.taskId])}
        {...context}
        openAgents={openAgents}
        openOrganization={organization}
        loadProjectActivity={overrides.loadProjectActivity}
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
    setDialog({ page: "organization", teamId, opener: document.activeElement });
  }
  function changed() {
    setRevision((value) => value + 1);
  }
  const sourceScope: ProjectScope = (contentRoute.page === "project"
    ? contentRoute.sourceScope
    : undefined) ??
    window.history.state?.workbenchProjectScope ?? { teamId: null };
  const back =
    route.page === "home" || route.page === "projects"
      ? undefined
      : route.page === "create" && route.fromHome
        ? { page: "home" as const }
        : contentRoute.page === "workflow"
          ? {
              page: "project" as const,
              projectId: contentRoute.projectId,
              sourceScope,
              workflowSelection: { id: contentRoute.workflowId, version: contentRoute.version },
            }
          : contentRoute.page === "task" || contentRoute.page === "goal-task"
            ? {
                page: "project" as const,
                projectId: contentRoute.projectId,
                sourceScope,
                section: "tasks" as const,
                focusTaskId: contentRoute.taskId,
              }
            : {
                ...(route.page === "create" ? route : sourceScope),
                page: "projects" as const,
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
      <div key={contentHash}>
        {contentRoute.page === "home" ? (
          <TeamHome
            onOrganization={organization}
            onCreateTeam={() => setDialog({ page: "create-team" })}
            refresh={revision}
          />
        ) : contentRoute.page === "projects" ? (
          <ProjectList scope={contentRoute} onOrganization={organization} refresh={revision} />
        ) : contentRoute.page === "create" ? (
          <ProjectEditor scope={contentRoute} cancelHref={back && routeHref(back)} />
        ) : contentRoute.page === "settings" ? (
          <ProjectEditor projectId={contentRoute.projectId} scope={sourceScope} />
        ) : contentRoute.page === "project" ? (
          <ProjectDetail
            projectId={contentRoute.projectId}
            {...(contentRoute.workflowSelection
              ? { workflowSelection: contentRoute.workflowSelection }
              : {})}
            focusTasks={contentRoute.section === "tasks"}
            focusTaskId={contentRoute.focusTaskId}
            refresh={revision}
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
