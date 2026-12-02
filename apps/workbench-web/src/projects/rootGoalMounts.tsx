import { useCopy } from "../i18n/LanguageProvider";
import { RootGoalComposer } from "./RootGoalComposer";
import { ProjectChat } from "./ProjectChat";
import type { ProductMountContext, ProductMounts } from "./productMounts";

function ProjectAssistant({ project, onClose }: Pick<ProductMountContext, "project" | "onClose">) {
  const t = useCopy();
  return (
    <main className="product-workspace">
      <div className="product-title-row">
        <h1>
          {t("项目助手 · {project}", "Project assistant · {project}", { project: project.name })}
        </h1>
        <button className="product-button" onClick={onClose}>
          {t("返回项目", "Back to project")}
        </button>
      </div>
      <section aria-label={t("项目群聊", "Project chat")}>
        <ProjectChat>
          <RootGoalComposer project={project} />
        </ProjectChat>
      </section>
    </main>
  );
}

export const rootGoalMounts: ProductMounts = {
  renderAssistant: ({ project, onClose }) => (
    <ProjectAssistant project={project} onClose={onClose} />
  ),
};
