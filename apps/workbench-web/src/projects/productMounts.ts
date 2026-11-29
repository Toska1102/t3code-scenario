import type { ReactNode } from "react";
import type {
  ProjectResult,
  WorkflowMaterial,
} from "../../../../packages/workbench-contracts/src/project/types";
import type { Translate } from "../i18n/runtime";

import type { AgentConnectionsGateway } from "../../../../packages/workbench-core/src/agents/application/AgentConnectionsGateway";
import type { OrganizationDialogProps } from "../../features/teams/organization";
import type { Project } from "./productClient";
import type { DispatchOrigin, ProductRoute, TaskDestination } from "./productRoutes";
import type {
  ProjectActivity,
  ProjectActivityTask,
  ProjectActivityWorkflow,
} from "../../../../packages/workbench-contracts/src/projectActivity";

export interface ProductIdentity {
  authenticated: boolean;
  sessionId?: string;
  requestReplayScope?: string;
  scopes?: readonly string[];
}

export interface WorkflowLink {
  id: string;
  version: string;
}

export type ProjectTask = ProjectActivityTask;
export type ProjectWorkflow = ProjectActivityWorkflow;

export interface ProductMountContext {
  project: Project;
  identity: ProductIdentity;
  navigate: (route: ProductRoute) => void;
  onClose: () => void;
}

export type TaskMountContext = ProductMountContext & {
  taskId: string;
  destination?: TaskDestination;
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
  createWorkflow?: (
    input: {
      projectId: string;
      prompt: string;
      materials: readonly WorkflowMaterial[];
      submissionKey: string;
    },
    requestReplayScope?: string,
  ) => Promise<ProjectResult<WorkflowLink>>;
  reviseWorkflow?: (
    projectId: string,
    workflow: WorkflowLink,
    translate: Translate,
  ) => Promise<void>;
  renderAssistant?: (context: ProductMountContext) => ReactNode;
  renderNewWorkflow?: (context: ProductMountContext) => ReactNode;
  renderWorkflow?: (
    context: ProductMountContext & {
      workflow: WorkflowLink;
      dispatchOrigin?: DispatchOrigin;
      stepId?: string;
    },
  ) => ReactNode;
  renderDispatch?: (
    context: ProductMountContext & { workflow: WorkflowLink; dispatchOrigin?: DispatchOrigin },
  ) => ReactNode;
  renderTask?: (context: TaskMountContext) => ReactNode;
  renderGoalTask?: (context: TaskMountContext) => ReactNode;
}
