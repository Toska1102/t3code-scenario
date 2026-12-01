import { useCallback, useRef } from "react";
import { useCopy } from "../i18n/LanguageProvider";

import { ResourceMessage } from "../product-shell/ProductShell";
import { DeleteButton } from "./DeleteButton";
import { productClient, type Project } from "./productClient";
import { routeHref, type ProjectScope } from "./productRoutes";
import { useResource } from "./useResource";

export function TeamHome({
  onOrganization,
  onCreateTeam,
  refresh,
}: {
  onOrganization: (teamId: string) => void;
  onCreateTeam: () => void;
  refresh: number;
}) {
  const t = useCopy();
  const heading = useRef<HTMLHeadingElement>(null);
  const load = useCallback(async (signal: AbortSignal) => {
    const [teams, projects, summary] = await Promise.all([
      productClient.teams(signal),
      productClient.projects({}, signal),
      productClient.summary(signal),
    ]);
    return { teams: teams.teams, projects: projects.projects, summary };
  }, []);
  const { resource, retry } = useResource(load, refresh);
  return (
    <main className="product-home">
      <div className="product-title-row">
        <h1 ref={heading} tabIndex={-1}>
          {t("团队总览", "Team overview")}
        </h1>
        <button className="product-button" onClick={onCreateTeam}>
          {t("新建团队", "New team")}
        </button>
      </div>
      <ResourceMessage resource={resource} retry={retry} />
      {resource.status === "ready" && (
        <>
          <dl className="product-stats">
            <div>
              <dd>{resource.value.summary.teams}</dd>
              <dt>{t("团队", "Teams")}</dt>
            </div>
            <div>
              <dd>
                <a href={routeHref({ page: "projects", teamId: null })}>
                  {resource.value.summary.projects}
                </a>
              </dd>
              <dt>{t("项目", "Projects")}</dt>
            </div>
            <div>
              <dd>{resource.value.summary.tasks}</dd>
              <dt>{t("项目任务", "Project tasks")}</dt>
            </div>
          </dl>
          <section className="product-team-grid" aria-label={t("团队列表", "Teams")}>
            {resource.value.teams.map((team) => {
              const projects = resource.value.projects.filter(
                (project) => project.teamId === team.id,
              );
              return (
                <article className="product-card product-team-card" key={team.id}>
                  <div className="product-title-row">
                    <h2>
                      <svg
                        className="product-team-icon"
                        aria-hidden="true"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                      >
                        <circle cx="9" cy="7" r="3" />
                        <path d="M2 21v-3a7 7 0 0 1 14 0v3M17 4a3 3 0 0 1 0 6M22 21v-3a7 7 0 0 0-3-6" />
                      </svg>
                      {team.name}
                    </h2>
                    <small>
                      {t("{count} 个项目", "Projects: {count}", { count: projects.length })}
                    </small>
                  </div>
                  <p className="product-muted">
                    {team.description || t("暂无团队说明。", "No team description.")}
                  </p>
                  <ProjectLinks projects={projects} scope={{ teamId: team.id }} />
                  <footer className="product-actions">
                    <a
                      className="product-button product-primary"
                      href={routeHref({ page: "projects", teamId: team.id })}
                    >
                      {t("查看项目 →", "View projects →")}
                    </a>
                    <button className="product-button" onClick={() => onOrganization(team.id)}>
                      {t("组织架构", "Organization")}
                    </button>
                    <DeleteButton
                      kind="team"
                      name={team.name}
                      remove={() => productClient.deleteTeam(team.id)}
                      onDeleted={() => {
                        retry();
                        heading.current?.focus({ preventScroll: true });
                      }}
                    />
                  </footer>
                </article>
              );
            })}
          </section>
          {resource.value.teams.length === 0 && (
            <section className="product-card product-empty">
              <h2>{t("还没有团队", "No teams yet")}</h2>
              <p>
                {t(
                  "创建团队来组织项目，也可以先创建项目，稍后再选择团队。",
                  "Create a team to organize projects, or create a project and choose a team later.",
                )}
              </p>
              <a
                className="product-button product-primary"
                href={routeHref({ page: "create", teamId: null, fromHome: true })}
              >
                {t("新建项目", "New project")}
              </a>
            </section>
          )}
          {resource.value.projects.some((project) => project.teamId === null) && (
            <section className="product-card product-unassigned">
              <h2>{t("未分配团队的项目", "Projects without a team")}</h2>
              <ProjectLinks
                projects={resource.value.projects.filter((project) => project.teamId === null)}
                scope={{ teamId: null, unassigned: true }}
              />
              <a
                className="product-button"
                href={routeHref({ page: "projects", teamId: null, unassigned: true })}
              >
                {t("查看未分配项目", "View unassigned projects")}
              </a>
            </section>
          )}
          <a className="product-all-projects" href={routeHref({ page: "projects", teamId: null })}>
            {t("查看全部项目 →", "View all projects →")}
          </a>
        </>
      )}
    </main>
  );
}

function ProjectLinks({ projects, scope }: { projects: Project[]; scope: ProjectScope }) {
  const t = useCopy();
  return projects.length ? (
    <ul className="product-project-links">
      {projects.map((project) => (
        <li key={project.id}>
          <a href={routeHref({ page: "project", projectId: project.id, sourceScope: scope })}>
            <span aria-hidden="true">▱</span>
            {project.name}
          </a>
        </li>
      ))}
    </ul>
  ) : (
    <p className="product-project-empty product-muted">{t("暂无项目。", "No projects yet.")}</p>
  );
}
