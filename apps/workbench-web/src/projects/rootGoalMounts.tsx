import { RootGoalComposer } from "./RootGoalComposer";
import { RootGoalTask } from "./RootGoalTask";
import type { ProductMounts } from "./productMounts";

const renderGoalTask: NonNullable<ProductMounts["renderGoalTask"]> = ({ project, taskId }) => (
  <RootGoalTask key={JSON.stringify([project.id, taskId])} project={project} taskId={taskId} />
);

export const rootGoalMounts: ProductMounts = {
  renderAssistant: ({ project, onClose }) => (
    <main className="product-workspace">
      <div className="product-title-row">
        <h1>项目助手 · {project.name}</h1>
        <button className="product-button" onClick={onClose}>
          返回项目
        </button>
      </div>
      <RootGoalComposer project={project} />
    </main>
  ),
  renderGoalTask,
  renderTask: renderGoalTask,
};
