import { useCallback } from "react";

import { ResourceMessage } from "../product-shell/ProductShell";
import { productClient } from "./productClient";
import { ProjectForm } from "./ProjectForm";
import { routeHref, type ProjectScope } from "./productRoutes";
import { useResource } from "./useResource";

export function ProjectEditor({
  projectId,
  scope,
  cancelHref,
}: {
  projectId?: string;
  scope: ProjectScope;
  cancelHref?: string | undefined;
}) {
  const teamId = projectId ? null : scope.teamId;
  const load = useCallback(
    async (signal: AbortSignal) => {
      const [teams, project] = await Promise.all([
        productClient.teams(signal),
        projectId ? productClient.project(projectId, signal) : undefined,
      ]);
      if (!projectId && teamId && !teams.teams.some((team) => team.id === teamId))
        throw new Error("此团队不存在，请返回团队首页。");
      return { teams: teams.teams, project };
    },
    [projectId, teamId],
  );
  const { resource, retry } = useResource(load);
  return resource.status === "ready" ? (
    <ProjectForm
      project={resource.value.project}
      teams={resource.value.teams}
      initialTeamId={teamId}
      cancelHref={
        cancelHref ??
        routeHref(
          projectId
            ? { page: "project", projectId, sourceScope: scope }
            : { ...scope, page: "projects" },
        )
      }
      onSaved={(project) => {
        window.location.hash = routeHref({
          page: "project",
          projectId: project.id,
          sourceScope: scope,
        });
      }}
    />
  ) : (
    <main className="product-settings">
      <ResourceMessage resource={resource} retry={retry} />
    </main>
  );
}
