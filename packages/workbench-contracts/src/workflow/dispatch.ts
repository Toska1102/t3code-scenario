export interface WorkflowDispatchDefinition {
  form: {
    title: string;
    description: string;
    fields: Array<{
      id: string;
      label: string;
      kind: "shortText" | "longText" | "file";
      required: boolean;
      help: string;
    }>;
  };
  snapshot: {
    workflowVersionId: string;
    projectId: string;
    teamId: string;
    organizationRevision?: number;
    steps: Array<{
      id: string;
      name: string;
      agentInstanceId: string;
      model: string;
      brief: string;
      dependsOn: string[];
    }>;
    review?: { title: string; stepId: string; reviewerId?: string; ownerNodeId?: string };
    reviews?: Array<{
      id: string;
      title: string;
      stepId: string;
      dependsOn: string[];
      reviewerId: string;
      ownerNodeId: string;
    }>;
    hardLimits: Array<{ kind: string; value: string; stepId: string }>;
  };
}
