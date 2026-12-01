import { useCallback, useRef } from "react";
import { useCopy } from "../i18n/LanguageProvider";

import { ResourceMessage } from "../product-shell/ProductShell";
import { DeleteButton } from "./DeleteButton";
import { productClient } from "./productClient";
import { routeHref, type ProjectScope } from "./productRoutes";
import { useResource } from "./useResource";

export function ProjectList({
  scope: { teamId, unassigned },
  onOrganization,
  refresh,
}: {
  scope: ProjectScope;
  onOrganization: (teamId: string) => void;
  refresh: number;
}) {
  const t = useCopy();
  const heading = useRef<HTMLHeadingElement>(null);
  const sourceScope = { teamId, ...(unassigned && { unassigned }) };
  const load = useCallback(
    async (signal: AbortSignal) => {
      const [teams, projects] = await Promise.all([
        productClient.teams(signal),
        productClient.projects(
          teamId === null ? { unassigned: unassigned === true } : { teamId },
          signal,
        ),
      ]);
      const team = teams.teams.find((candidate) => candidate.id === teamId);
      if (teamId !== null && !team) throw new Error("此团队不存在，请返回团队首页。");
      return { team, projects: projects.projects };
    },
    [teamId, unassigned],
  );
  const { resource, retry } = useResource(load, refresh);
  return (
    <main className="product-workspace">
      <div className="product-title-row">
        <h1 ref={heading} tabIndex={-1}>
          {resource.status === "ready" && resource.value.team
            ? t("{team}的项目", "Projects for {team}", { team: resource.value.team.name })
            : unassigned
              ? t("未分配团队的项目", "Projects without a team")
              : t("项目列表", "Projects")}
        </h1>
        <div className="product-actions">
          {teamId && (
            <button className="product-button" onClick={() => onOrganization(teamId)}>
              {t("组织架构", "Organization")}
            </button>
          )}
          <a
            className="product-button product-primary"
            href={routeHref({ page: "create", ...sourceScope })}
          >
            {t("新建项目", "New project")}
          </a>
        </div>
      </div>
      <ResourceMessage resource={resource} retry={retry} />
      {resource.status === "ready" && (
        <section className="product-project-grid" aria-label={t("项目列表", "Projects")}>
          {resource.value.projects.map((project) => (
            <article key={project.id} className="product-card">
              <h2>
                <a href={routeHref({ page: "project", projectId: project.id, sourceScope })}>
                  {project.name}
                </a>
              </h2>
              <p className="product-muted">
                {project.workDirectory ?? t("本地工作目录未设置", "No local working directory")}
              </p>
              <p>{t("{count} 个任务", "Tasks: {count}", { count: project.taskCount })}</p>
              <footer className="product-actions">
                <a
                  className="product-button"
                  href={routeHref({ page: "settings", projectId: project.id })}
                >
                  {t("编辑项目", "Edit project")}
                </a>
                <DeleteButton
                  kind="project"
                  name={project.name}
                  remove={() => productClient.deleteProject(project.id)}
                  onDeleted={() => {
                    retry();
                    heading.current?.focus({ preventScroll: true });
                  }}
                />
              </footer>
            </article>
          ))}
          {resource.value.projects.length === 0 && (
            <p className="product-muted">
              {t(
                "暂无项目。点击「新建项目」开始。",
                "No projects yet. Select New project to get started.",
              )}
            </p>
          )}
        </section>
      )}
    </main>
  );
}
