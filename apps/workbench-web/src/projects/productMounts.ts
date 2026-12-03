import type { ReactNode } from "react";
import type { AgentConnectionsGateway } from "../../../../packages/workbench-core/src/agents/application/AgentConnectionsGateway";
import type { OrganizationDialogProps } from "../../features/teams/organization";
import type { Project } from "./productClient";
import type { ProductRoute, TaskDestination } from "./productRoutes";
import type {
  ProjectActivity,
  ProjectActivityTask,
} from "../../../../packages/workbench-contracts/src/projectActivity";

import type { ProductIdentity } from "./productIdentity.ts";
export type { ProductIdentity } from "./productIdentity.ts";

export type ProjectTask = ProjectActivityTask;

export interface ProductMountContext {
  project: Project;
  identity: ProductIdentity;
  navigate: (route: ProductRoute) => void;
  onClose: () => void;
}

export type TaskMountContext = ProductMountContext & {
  taskId: string;
  destination?: TaskDestination;
  roundId?: string;
};

export interface ProductMounts {
  agentGateway?: AgentConnectionsGateway;
  loadOrganizationReferences?: (
    teamId: string,
    signal: AbortSignal,
  ) => Promise<
    Pick<
      OrganizationDialogProps,
      | "people"
      | "agentInstances"
      | "workflowUsageByNode"
      | "availableTools"
      | "availableModels"
      | "agentSummary"
      | "workflowReferences"
    >
  >;
  loadProjectActivity?: (projectId: string, signal: AbortSignal) => Promise<ProjectActivity>;
  renderAssistant?: (context: ProductMountContext) => ReactNode;
  renderTask?: (context: TaskMountContext) => ReactNode;
  renderGoalTask?: (context: TaskMountContext) => ReactNode;
}
