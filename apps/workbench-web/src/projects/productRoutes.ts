export type ProjectScope = { teamId: string | null; unassigned?: true };

export type TaskDestination =
  | { section: "results" }
  | { section: "review"; stepId?: string; attempt?: number };

export type ProductRoute =
  | { page: "home" }
  | ({ page: "projects" } & ProjectScope)
  | ({ page: "create"; fromHome?: true } & ProjectScope)
  | {
      page: "project";
      projectId: string;
      sourceScope?: ProjectScope;
      section?: "tasks";
      focusTaskId?: string;
      workflowSelection?: { id: string; version: string };
    }
  | { page: "settings"; projectId: string }
  | { page: "assistant" | "new-workflow"; projectId: string }
  | {
      page: "workflow" | "dispatch";
      projectId: string;
      workflowId: string;
      version: string;
      dispatchOrigin?: DispatchOrigin;
      stepId?: string;
    }
  | { page: "task" | "goal-task"; projectId: string; taskId: string; destination?: TaskDestination }
  | { page: "not-found" };

export interface DispatchOrigin {
  version: string;
  taskId?: string;
}

export function routeHref(route: ProductRoute): string {
  const encode = encodeURIComponent;
  switch (route.page) {
    case "home":
      return "#/";
    case "projects":
    case "create": {
      const path =
        route.teamId === null ? "#/projects" : `#/teams/${encode(route.teamId)}/projects`;
      if (route.page === "create" && route.fromHome) return "#/projects/new?from=home";
      return `${path}${route.page === "create" ? "/new" : ""}${route.unassigned ? "?unassigned=true" : ""}`;
    }
    case "project": {
      const params = new URLSearchParams();
      if (route.sourceScope?.unassigned) params.set("unassigned", "true");
      if (route.sourceScope?.teamId) params.set("teamId", route.sourceScope.teamId);
      if (route.section) params.set("section", route.section);
      if (route.focusTaskId) params.set("task", route.focusTaskId);
      if (route.workflowSelection) {
        params.set("workflow", route.workflowSelection.id);
        params.set("version", route.workflowSelection.version);
      }
      return `#/projects/${encode(route.projectId)}${params.size ? `?${params}` : ""}`;
    }
    case "settings":
    case "assistant":
    case "new-workflow":
      return `#/projects/${encode(route.projectId)}/${route.page}`;
    case "workflow":
    case "dispatch": {
      const origin = route.dispatchOrigin;
      const params = new URLSearchParams({
        ...(origin
          ? { fromVersion: origin.version, ...(origin.taskId ? { fromTask: origin.taskId } : {}) }
          : {}),
        ...(route.page === "workflow" && route.stepId ? { step: route.stepId } : {}),
      });
      const query = params.size ? `?${params}` : "";
      return `#/projects/${encode(route.projectId)}/workflows/${encode(route.workflowId)}/versions/${encode(route.version)}${route.page === "dispatch" ? "/dispatch" : ""}${query}`;
    }
    case "task":
    case "goal-task": {
      const params = new URLSearchParams();
      const destination = route.destination;
      if (destination) params.set("section", destination.section);
      if (destination?.section === "review") {
        if (destination.stepId) params.set("step", destination.stepId);
        if (destination.attempt !== undefined) params.set("attempt", String(destination.attempt));
      }
      return `#/projects/${encode(route.projectId)}/${route.page === "task" ? "tasks" : "goals"}/${encode(route.taskId)}${params.size ? `?${params}` : ""}`;
    }
    case "not-found":
      return "#/not-found";
  }
}

export function parseProductRoute(hash: string): ProductRoute {
  try {
    const [path = "/", query] = (hash.replace(/^#/, "") || "/").split("?", 2);
    if (path === "/") return { page: "home" };
    const params = new URLSearchParams(query);
    const unassigned = params.get("unassigned") === "true" ? { unassigned: true as const } : {};
    if (path === "/projects") return { page: "projects", teamId: null, ...unassigned };
    if (path === "/projects/new" && params.get("from") === "home")
      return { page: "create", teamId: null, fromHome: true };
    if (path === "/projects/new") return { page: "create", teamId: null, ...unassigned };
    const segments = path.split("/").slice(1).map(decodeURIComponent);
    if (segments[0] === "teams" && segments[1] && segments[2] === "projects") {
      if (segments.length === 3) return { page: "projects", teamId: segments[1] };
      if (segments.length === 4 && segments[3] === "new")
        return { page: "create", teamId: segments[1] };
    }
    if (segments[0] === "projects" && segments[1]) {
      const projectId = segments[1];
      if (segments.length === 2) {
        const teamId = params.get("teamId");
        const focusTaskId = params.get("task");
        const id = params.get("workflow");
        const version = params.get("version");
        return {
          page: "project",
          projectId,
          ...(teamId || unassigned.unassigned ? { sourceScope: { teamId, ...unassigned } } : {}),
          ...(params.get("section") === "tasks" ? { section: "tasks" } : {}),
          ...(focusTaskId ? { focusTaskId } : {}),
          ...(id && version && (version === "draft" || /^[1-9]\d*$/.test(version))
            ? { workflowSelection: { id, version } }
            : {}),
        };
      }
      const action = segments[2];
      if (
        segments.length === 3 &&
        (action === "settings" || action === "assistant" || action === "new-workflow")
      )
        return { page: action, projectId };
      if (segments.length === 4 && (action === "tasks" || action === "goals") && segments[3]) {
        const section = params.get("section");
        const stepId = params.get("step");
        const attempt = Number(params.get("attempt"));
        const destination: TaskDestination | undefined =
          section === "results"
            ? { section }
            : section === "review"
              ? {
                  section,
                  ...(stepId ? { stepId } : {}),
                  ...(Number.isSafeInteger(attempt) && attempt > 0 ? { attempt } : {}),
                }
              : undefined;
        return {
          page: action === "tasks" ? "task" : "goal-task",
          projectId,
          taskId: segments[3],
          ...(destination ? { destination } : {}),
        };
      }
      if (action === "workflows" && segments[3] && segments[4] === "versions" && segments[5]) {
        const fromVersion = params.get("fromVersion");
        const taskId = params.get("fromTask");
        const dispatchOrigin =
          fromVersion && /^[1-9]\d*$/.test(fromVersion)
            ? { dispatchOrigin: { version: fromVersion, ...(taskId ? { taskId } : {}) } }
            : {};
        const stepId = params.get("step");
        if (segments.length === 6)
          return {
            page: "workflow",
            projectId,
            workflowId: segments[3],
            version: segments[5],
            ...dispatchOrigin,
            ...(stepId ? { stepId } : {}),
          };
        if (segments.length === 7 && segments[6] === "dispatch")
          return {
            page: "dispatch",
            projectId,
            workflowId: segments[3],
            version: segments[5],
            ...dispatchOrigin,
          };
      }
    }
  } catch {
    return { page: "not-found" };
  }
  return { page: "not-found" };
}
