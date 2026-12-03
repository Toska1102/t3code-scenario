export type ProjectScope = { teamId: string | null; unassigned?: true };

export type TaskDestination =
  | { section: "results"; resultId?: string }
  | { section: "review"; stepId?: string; attempt?: number }
  | { section: "step"; stepId: string; attempt: number };

export type ProductRoute =
  | { page: "home" }
  | ({ page: "projects" } & ProjectScope)
  | ({ page: "create"; fromHome?: true } & ProjectScope)
  | {
      page: "project";
      projectId: string;
      sourceScope?: ProjectScope;
      section?: "tasks" | "assistant";
      focusTaskId?: string;
    }
  | { page: "settings"; projectId: string }
  | { page: "assistant"; projectId: string }
  | {
      page: "task" | "goal-task";
      projectId: string;
      taskId: string;
      destination?: TaskDestination;
      roundId?: string;
    }
  | { page: "not-found" };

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
      return `#/projects/${encode(route.projectId)}${params.size ? `?${params}` : ""}`;
    }
    case "settings":
    case "assistant":
      return `#/projects/${encode(route.projectId)}/${route.page}`;
    case "task":
    case "goal-task": {
      const params = new URLSearchParams();
      const destination = route.destination;
      if (destination) params.set("section", destination.section);
      if (destination?.section === "results" && destination.resultId)
        params.set("result", destination.resultId);
      if (destination?.section === "review" || destination?.section === "step") {
        if (destination.stepId) params.set("step", destination.stepId);
        if (destination.attempt !== undefined) params.set("attempt", String(destination.attempt));
      }
      if (route.roundId) params.set("round", route.roundId);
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
        const section = params.get("section");
        return {
          page: "project",
          projectId,
          ...(teamId || unassigned.unassigned ? { sourceScope: { teamId, ...unassigned } } : {}),
          ...(section === "tasks" || section === "assistant" ? { section } : {}),
          ...(focusTaskId ? { focusTaskId } : {}),
        };
      }
      const action = segments[2];
      if (segments.length === 3 && (action === "settings" || action === "assistant"))
        return { page: action, projectId };
      if (segments.length === 4 && (action === "tasks" || action === "goals") && segments[3]) {
        const section = params.get("section");
        const stepId = params.get("step");
        const resultId = params.get("result");
        const roundId = params.get("round");
        const attempt = Number(params.get("attempt"));
        const destination: TaskDestination | undefined =
          section === "step" && stepId && Number.isSafeInteger(attempt) && attempt > 0
            ? { section, stepId, attempt }
            : section === "results"
              ? { section, ...(resultId && { resultId }) }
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
          ...(roundId ? { roundId } : {}),
        };
      }
      if (action === "new-workflow" || action === "workflows") {
        const taskId = segments.at(-1) === "dispatch" ? params.get("fromTask") : null;
        return taskId ? { page: "task", projectId, taskId } : { page: "project", projectId };
      }
    }
  } catch {
    return { page: "not-found" };
  }
  return { page: "not-found" };
}
