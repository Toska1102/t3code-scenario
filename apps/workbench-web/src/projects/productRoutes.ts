export type ProductRoute =
  | { page: "home" }
  | { page: "projects"; teamId: string | null }
  | { page: "create"; teamId: string | null }
  | { page: "project"; projectId: string; workflowSelection?: { id: string; version: string } }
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
  | { page: "task"; projectId: string; taskId: string; section?: TaskSection }
  | { page: "goal-task"; projectId: string; taskId: string; section?: TaskSection }
  | { page: "not-found" };

export type TaskSection = "review" | "results";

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
      return route.teamId === null ? "#/projects" : `#/teams/${encode(route.teamId)}/projects`;
    case "create":
      return `${routeHref({ page: "projects", teamId: route.teamId })}/new`;
    case "project": {
      const selected = route.workflowSelection;
      const query = selected
        ? `?${new URLSearchParams({ workflow: selected.id, version: selected.version })}`
        : "";
      return `#/projects/${encode(route.projectId)}${query}`;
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
    case "goal-task":
      return `#/projects/${encode(route.projectId)}/${route.page === "task" ? "tasks" : "goals"}/${encode(route.taskId)}${route.section ? `?section=${route.section}` : ""}`;
    case "not-found":
      return "#/not-found";
  }
}

export function parseProductRoute(hash: string): ProductRoute {
  try {
    const [path = "/", query] = (hash.replace(/^#/, "") || "/").split("?");
    if (path === "/") return { page: "home" };
    if (path === "/projects") return { page: "projects", teamId: null };
    if (path === "/projects/new") return { page: "create", teamId: null };
    const segments = path.split("/").slice(1).map(decodeURIComponent);
    if (segments[0] === "teams" && segments[1] && segments[2] === "projects") {
      if (segments.length === 3) return { page: "projects", teamId: segments[1] };
      if (segments.length === 4 && segments[3] === "new")
        return { page: "create", teamId: segments[1] };
    }
    if (segments[0] === "projects" && segments[1]) {
      const projectId = segments[1];
      if (segments.length === 2) {
        const params = new URLSearchParams(query);
        const id = params.get("workflow");
        const version = params.get("version");
        return {
          page: "project",
          projectId,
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
        const section = new URLSearchParams(query).get("section");
        return {
          page: action === "tasks" ? "task" : "goal-task",
          projectId,
          taskId: segments[3],
          ...(section === "review" || section === "results" ? { section } : {}),
        };
      }
      if (action === "workflows" && segments[3] && segments[4] === "versions" && segments[5]) {
        const params = new URLSearchParams(query);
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
