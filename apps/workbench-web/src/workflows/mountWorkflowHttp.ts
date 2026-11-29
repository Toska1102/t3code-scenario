import { mountWorkflowEditor, type WorkflowEditorMountOptions } from "./mountWorkflowEditor.ts";
import {
  mountCreateWorkflowPanel,
  type CreateWorkflowPanelMountOptions,
} from "./mountCreateWorkflowPanel.ts";
import { createWorkflowHttpClient, type WorkflowHttpClientOptions } from "./workflowHttpClient.ts";

export async function mountHttpWorkflowEditor(
  options: Omit<
    WorkflowEditorMountOptions,
    "operations" | "draft" | "teamGraph" | "versions" | "project"
  > & { projectId: string; workflowId: string; http?: WorkflowHttpClientOptions },
) {
  const client = createWorkflowHttpClient(options.projectId, options.http);
  const snapshot = await client.loadEditor(options.workflowId);
  const editor = mountWorkflowEditor({
    ...options,
    draft: snapshot.draft,
    teamGraph: snapshot.teamGraph,
    versions: snapshot.versions,
    project: { teamName: snapshot.teamGraph.teamName, pageName: snapshot.project.name },
    operations: client,
  });
  return {
    ...editor,
    loadDispatchDefinition: (versionNumber: number) =>
      client.getDispatchDefinition(options.workflowId, versionNumber),
    loadDispatchForm: (versionNumber: number) =>
      client.getDispatchForm(options.workflowId, versionNumber),
  };
}

export function mountHttpCreateWorkflowPanel(
  options: Omit<CreateWorkflowPanelMountOptions, "operations"> & {
    projectId: string;
    http?: WorkflowHttpClientOptions;
  },
) {
  return mountCreateWorkflowPanel({
    ...options,
    operations: createWorkflowHttpClient(options.projectId, options.http),
  });
}
