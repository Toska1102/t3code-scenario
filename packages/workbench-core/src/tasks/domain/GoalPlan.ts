import type { OrgNode } from "../../teams/organization/Organization.ts";
import type { WorkbenchReviewStep } from "../workbenchReview.ts";

interface GoalReviewRuleRef {
  readonly ownerNodeId: string;
  readonly ruleId: string;
}

interface WorkbenchGoalReviewRequirements {
  readonly teamId: string;
  readonly rules: readonly GoalReviewRuleRef[];
}

interface GoalPlanStep {
  readonly id: string;
  readonly nodeId: string;
  readonly expectedOutput: string;
  readonly taskType: string;
  readonly reviewRules?: readonly GoalReviewRuleRef[] | undefined;
  readonly reviewRuleIds?: readonly string[] | undefined;
}

export function goalPlanIssue(
  steps: readonly GoalPlanStep[],
  agentIds: readonly string[],
): string | undefined {
  const ids = new Set(steps.map((item) => item.id));
  if (
    ids.size !== steps.length ||
    steps.some(
      (item) =>
        !/^[A-Za-z][A-Za-z0-9_-]*$/.test(item.id) ||
        !agentIds.includes(item.nodeId) ||
        !item.expectedOutput.trim() ||
        !item.taskType.trim(),
    )
  ) {
    return "The plan has an invalid step, execution role, or expected output. Reply here to request a corrected plan.";
  }
}

const ruleKey = ({ ownerNodeId, ruleId }: GoalReviewRuleRef) =>
  JSON.stringify([ownerNodeId, ruleId]);
const gateSegment = (id: string) => id.replaceAll("%", "%25").replaceAll("/", "%2F");
// Existing review records keep the gate IDs written by the pinned legacy plan.
export const gateId = (stepId: string, ownerNodeId: string, ruleId: string, scoped: boolean) =>
  scoped
    ? `review/${stepId}/${gateSegment(ownerNodeId)}/${gateSegment(ruleId)}`
    : `review/${stepId}/${ownerNodeId}/${ruleId}`;

function pinnedGoalReviewer(reviewer: OrgNode | undefined, localReviewerId: string | undefined) {
  if (!reviewer || reviewer.assignee?.kind === "agent") return undefined;
  const configured = reviewer.assignee?.personId;
  return configured?.trim() ? configured : (localReviewerId ?? configured);
}

export function reviewRequirementsIssue(
  requirements: WorkbenchGoalReviewRequirements,
  context: { readonly teamId: string; readonly nodes: readonly OrgNode[] },
  localReviewerId?: string,
) {
  if (requirements.teamId !== context.teamId)
    return "The project’s team changed. Select review rules from the current team and reply here.";
  for (const ref of requirements.rules) {
    const owner = context.nodes.find((node) => node.id === ref.ownerNodeId);
    const matches = owner?.reviewRules.filter((rule) => rule.id === ref.ruleId) ?? [];
    if (matches.length !== 1)
      return `Required review ${ref.ruleId} on ${owner?.name ?? ref.ownerNodeId} is missing or ambiguous. Fix the organization or select a replacement review and reply here.`;
    const reviewer = context.nodes.find((node) => node.id === matches[0]!.reviewerNodeId);
    if (!pinnedGoalReviewer(reviewer, localReviewerId)?.trim())
      return `Required review ${ref.ruleId} on ${owner!.name} needs an assigned human reviewer. Fix the organization or select a replacement review and reply here.`;
  }
}

export function goalReviewGates(
  steps: readonly GoalPlanStep[],
  nodes: readonly OrgNode[],
  requirements: WorkbenchGoalReviewRequirements | undefined,
  localReviewerId?: string,
): { gates: Map<string, WorkbenchReviewStep[]>; reviewSteps: WorkbenchReviewStep[] } | string {
  const reviewSteps: WorkbenchReviewStep[] = [];
  const gates = new Map<string, WorkbenchReviewStep[]>();
  const covered = new Set<string>();
  for (const item of steps) {
    const ancestors = new Set([item.nodeId]);
    for (let depth = 0; depth < nodes.length; depth++) {
      for (const node of nodes)
        if (ancestors.has(node.id)) for (const parent of node.parentIds) ancestors.add(parent);
    }
    const scopedNodes = nodes.filter((node) => ancestors.has(node.id));
    const requested = new Set(item.reviewRuleIds);
    const unmatched = new Set(requested);
    const refs = new Set(item.reviewRules?.map(ruleKey));
    if (requirements) {
      for (const id of requested) {
        const matches = scopedNodes.flatMap((node) =>
          node.reviewRules.filter((rule) => rule.id === id),
        );
        if (matches.length > 1)
          return `Step ${item.id} must identify the owner role for ambiguous review rule ${id}. Reply here to retry planning.`;
      }
    }
    for (const node of scopedNodes) {
      for (const rule of node.reviewRules) {
        const ref = ruleKey({ ownerNodeId: node.id, ruleId: rule.id });
        const explicit = refs.has(ref) || requested.has(rule.id);
        const automatic =
          rule.required && (rule.taskType === "*" || rule.taskType === item.taskType);
        if (!explicit && !automatic) continue;
        if (requirements && node.reviewRules.filter((entry) => entry.id === rule.id).length !== 1)
          return `Review rule ${rule.id} on ${node.name} is duplicated. Fix the organization and reply here.`;
        refs.delete(ref);
        unmatched.delete(rule.id);
        covered.add(ref);
        const reviewer = nodes.find((entry) => entry.id === rule.reviewerNodeId);
        const reviewerId = pinnedGoalReviewer(reviewer, localReviewerId);
        if (!reviewer || reviewerId === undefined || (requirements && !reviewerId.trim()))
          return `Required review ${rule.id} on ${node.name} needs an assigned human reviewer. Fix the organization and reply here.`;
        const id = gateId(item.id, node.id, rule.id, requirements !== undefined);
        const gate = {
          stepId: id,
          dependsOn: [item.id],
          executor: reviewer.name,
          reviewerId,
          assignedReviewerOnly: true,
        };
        gates.set(item.id, [...(gates.get(item.id) ?? []), gate]);
        reviewSteps.push(gate);
      }
    }
    if (unmatched.size || refs.size)
      return `Step ${item.id} refers to review rules outside its role or reporting chain: ${[...unmatched, ...refs].join(", ")}. Reply with what this step should produce and who should review it.`;
  }
  const missing = requirements?.rules.filter((ref) => !covered.has(ruleKey(ref))) ?? [];
  if (missing.length)
    return `The plan omitted required review for ${missing.map(({ ownerNodeId, ruleId }) => `${ruleId} on ${nodes.find((node) => node.id === ownerNodeId)?.name ?? ownerNodeId}`).join(", ")}. Reply with the output to review and the role that should produce it, or select corrected review rules.`;
  return { gates, reviewSteps };
}
