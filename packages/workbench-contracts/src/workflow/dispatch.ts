export interface FirstDispatchPreview {
  draftRevision: number;
  versionNumber: number;
  confirmed: boolean;
  structureProblems: import("./types.ts").WorkflowProblem[];
  form: WorkflowDispatchDefinition["form"];
  deliverable: string;
  steps: Array<{ id: string; title: string; owner: string; mode: "execution" | "humanReview" }>;
  materials: Array<{ materialId: string; name: string }>;
}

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
    deliverableStepId?: string;
    deliverable?: string;
    steps: Array<{
      id: string;
      name: string;
      agentInstanceId: string;
      roleName?: string;
      expectedOutput?: string;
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
