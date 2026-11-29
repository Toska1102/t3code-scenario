export interface ConfigurationImpactTarget {
  teamId?: string;
  instanceId?: string;
  modelId?: string;
}

export interface ConfigurationImpact {
  nodes: { id: string; name: string; teamId: string }[];
  workflows: {
    id: string;
    name: string;
    projectId: string;
    projectName: string;
    nodeIds: string[];
  }[];
}
