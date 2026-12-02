import type { OrgNode } from "../../teams/organization/Organization.ts";
import { assembleContext } from "./ContextBudget.ts";

export function assemblePlanningContext(input: {
  readonly root: OrgNode;
  readonly nodes: readonly OrgNode[];
  readonly goal: string;
  readonly reviews: readonly { readonly ownerNodeId: string; readonly ruleId: string }[];
  readonly feedback: string;
  readonly answers: readonly string[];
  readonly materialIds?: readonly string[];
  readonly organizationRevision: number;
  readonly planningRound: number;
  readonly limit: number;
  readonly reservedChars: number;
  readonly expand: (text: string) => string;
}) {
  const { root, nodes } = input;
  const agentIds = nodes
    .filter(
      (node) => node.type === "role" && node.id !== root.id && node.assignee?.kind === "agent",
    )
    .map((node) => node.id);
  const organization = {
    rootNodeId: root.id,
    nodes: nodes.map((node) => ({
      id: node.id,
      name: node.name,
      type: node.type,
      responsibility: node.responsibility,
      parentIds: node.parentIds,
      assigneeKind: node.assignee?.kind ?? null,
      reviewRules: node.reviewRules,
    })),
  };
  const omittedHandbookChars = nodes.reduce(
    (total, node) => total + (node.id === root.id ? 0 : node.prompt.length),
    0,
  );
  const sections = [
    {
      source: "planning_instructions",
      text: `Plan the team's execution. Use these exact Agent role IDs: ${JSON.stringify(agentIds)}. Model research acceptance, writing, and verification as separate Agent steps whenever the process requires them. Put the producer's step ID in the dependencies of work that needs its output. For every required human decision, put its exact {ownerNodeId, ruleId} in reviewRules on the step producing the material to review. Cover every goal review requirement below. The runtime will wait for approval before starting downstream steps or saving the final result. Use rules from that role or its ancestors. If a needed human decision cannot be expressed using those rules, ask how to configure it: needsInput=true, steps=[]. Include a concrete expectedOutput for each step, including the material the root needs to produce the final deliverable. Return id, nodeId, input, dependsOn, expectedOutput, taskType, reviewRules. If essential information is missing, set needsInput=true, steps=[] and ask a specific question in message. Never request internal thread ids.`,
    },
    { source: "root_instructions", text: `Root instructions: ${root.prompt}` },
    { source: "goal", text: `Original goal: ${input.goal}` },
    ...(input.materialIds?.length
      ? [
          {
            source: "planning_materials",
            text: `Attached material IDs: ${JSON.stringify(input.materialIds)}`,
          },
        ]
      : []),
    { source: "role_directory", text: `Organization: ${JSON.stringify(organization)}` },
    { source: "required_reviews", text: `Required goal reviews: ${JSON.stringify(input.reviews)}` },
    { source: "planning_feedback", text: `Previous planning feedback: ${input.feedback}` },
    { source: "user_answers", text: `User answers: ${JSON.stringify(input.answers)}` },
  ];
  const omitted =
    omittedHandbookChars > 0
      ? [
          {
            source: "role_handbooks",
            chars: omittedHandbookChars,
            reason: "reserved_for_role_execution",
          },
        ]
      : [];
  return {
    agentIds,
    organizationRevision: input.organizationRevision,
    planningRound: input.planningRound,
    ...assembleContext({ ...input, sections, omitted }),
  };
}
