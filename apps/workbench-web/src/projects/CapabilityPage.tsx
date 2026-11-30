import { taskHint } from "../tasks/taskIdentity";
import { Component, useCallback, type ReactNode } from "react";

import { ProjectBreadcrumb, ResourceMessage } from "../product-shell/ProductShell";
import { useCopy } from "../i18n/LanguageProvider";
import type { Translate } from "../i18n/runtime";
import { productClient } from "./productClient";
import type { ProductIdentity, ProductMountContext, ProductMounts } from "./productMounts";
import { routeHref, type ProductRoute } from "./productRoutes";
import { useResource } from "./useResource";

type CapabilityRoute = Extract<
  ProductRoute,
  { page: "assistant" | "new-workflow" | "workflow" | "dispatch" | "task" | "goal-task" }
>;

const labels = (t: Translate) => ({
  assistant: t("项目助手", "Project assistant"),
  "new-workflow": t("新建任务工作流", "New task workflow"),
  workflow: t("工作流编辑器", "Workflow editor"),
  dispatch: t("派发任务", "Dispatch task"),
  task: t("任务详情", "Task details"),
  "goal-task": t("目标详情", "Goal details"),
});

export function CapabilityPage({
  route,
  mounts,
  identity,
  onClose,
}: {
  route: CapabilityRoute;
  mounts: ProductMounts;
  identity: ProductIdentity;
  onClose?: () => void;
}) {
  const t = useCopy();
  const label = labels(t)[route.page];
  const load = useCallback(
    (signal: AbortSignal) => productClient.project(route.projectId, signal),
    [route.projectId],
  );
  const { resource, retry } = useResource(load);
  const close =
    onClose ??
    (() => {
      window.location.hash = routeHref({
        page: "project",
        projectId: route.projectId,
        ...("taskId" in route
          ? { section: "tasks", focusTaskId: route.taskId }
          : route.page === "workflow"
            ? { workflowSelection: { id: route.workflowId, version: route.version } }
            : {}),
      });
    });
  if (resource.status !== "ready")
    return (
      <main className="product-workspace">
        <ResourceMessage resource={resource} retry={retry} />
      </main>
    );
  const context: ProductMountContext = {
    project: resource.value,
    identity,
    navigate: (next) => {
      window.location.hash = routeHref(next);
    },
    onClose: close,
  };
  const mounted =
    route.page === "assistant"
      ? mounts.renderAssistant
      : route.page === "new-workflow"
        ? mounts.renderNewWorkflow
        : route.page === "goal-task"
          ? mounts.renderGoalTask
          : route.page === "task"
            ? mounts.renderTask
            : route.page === "dispatch"
              ? mounts.renderDispatch
              : mounts.renderWorkflow;
  if (!mounted)
    return (
      <main className="product-workspace">
        <h1>{label}</h1>
        <div className="product-error" role="alert">
          <p>
            {t(
              "{label}尚未挂载。当前项目和链接已保留，接入真实服务后可继续。",
              "{label} is not available yet. Your project and link are still available.",
              { label },
            )}
          </p>
          {"workflowId" in route && (
            <p>
              {t("工作流 {id} · 版本 {version}", "Workflow {id} · Version {version}", {
                id: route.workflowId,
                version: route.version,
              })}
            </p>
          )}
          {"taskId" in route && (
            <p tabIndex={0} {...taskHint(route.taskId)}>
              {t("任务", "Task")}
            </p>
          )}
        </div>
        <button className="product-button" onClick={close}>
          {t("返回项目", "Back to project")}
        </button>
      </main>
    );
  return (
    <MountBoundary onClose={close} t={t}>
      {route.page !== "dispatch" && (
        <ProjectBreadcrumb>
          {resource.value.name}
          <span className="product-muted">
            {" / "}
            {route.page === "workflow" || route.page === "new-workflow"
              ? t("任务工作流", "Task workflow")
              : route.page === "assistant"
                ? t("项目助手", "Project assistant")
                : t("具体任务", "Task details")}
          </span>
        </ProjectBreadcrumb>
      )}
      <MountedCapability route={route} mounts={mounts} context={context} />
    </MountBoundary>
  );
}

function MountedCapability({
  route,
  mounts,
  context,
}: {
  route: CapabilityRoute;
  mounts: ProductMounts;
  context: ProductMountContext;
}) {
  switch (route.page) {
    case "assistant":
      return mounts.renderAssistant!(context);
    case "new-workflow":
      return mounts.renderNewWorkflow!(context);
    case "task":
    case "goal-task": {
      const render = route.page === "task" ? mounts.renderTask! : mounts.renderGoalTask!;
      return render({
        ...context,
        taskId: route.taskId,
        ...(route.destination ? { destination: route.destination } : {}),
      });
    }
    case "dispatch":
      return mounts.renderDispatch!({
        ...context,
        workflow: { id: route.workflowId, version: route.version },
        ...(route.dispatchOrigin ? { dispatchOrigin: route.dispatchOrigin } : {}),
      });
    case "workflow":
      return mounts.renderWorkflow!({
        ...context,
        workflow: { id: route.workflowId, version: route.version },
        ...(route.stepId ? { stepId: route.stepId } : {}),
        ...(route.dispatchOrigin ? { dispatchOrigin: route.dispatchOrigin } : {}),
      });
  }
}

class MountBoundary extends Component<
  { children: ReactNode; onClose: () => void; t: Translate },
  { error: { message?: string } | null }
> {
  override state: { error: { message?: string } | null } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? { message: error.message } : {} };
  }
  override render() {
    const { t } = this.props;
    return this.state.error ? (
      <main className="product-workspace">
        <div role="alert" className="product-error">
          {this.state.error.message ?? t("功能加载失败。", "Could not load this view.")}
        </div>
        <button className="product-button" onClick={() => this.setState({ error: null })}>
          {t("重试", "Retry")}
        </button>
        <button className="product-button" onClick={this.props.onClose}>
          {t("返回项目", "Back to project")}
        </button>
      </main>
    ) : (
      this.props.children
    );
  }
}
