import type {
  NodeBinding,
  TeamGraphNode,
  TeamGraphSnapshot,
  WorkflowStep,
  WorkflowVersionRecord,
} from "../../../workbench-contracts/src/workflow/types.ts";
import * as Schema from "effect/Schema";
import { fieldKeyPattern } from "./validation.ts";
import type { WorkflowDispatchDefinition } from "../../../workbench-contracts/src/workflow/dispatch.ts";
import { findGraphProblems } from "./graph.ts";
import { applicableReviewRules, candidatePool } from "./members.ts";

export class WorkflowDispatchUnsupported extends Schema.TaggedError<WorkflowDispatchUnsupported>()(
  "WorkflowDispatchUnsupported",
  { message: Schema.String, stepId: Schema.optional(Schema.String) },
) {}

function refuse(message: string, stepId?: string): never {
  throw new WorkflowDispatchUnsupported({
    message,
    ...(stepId === undefined ? {} : { stepId }),
  });
}

function sameBinding(before: NodeBinding, current: NodeBinding): boolean {
  if (before === null || current === null) return before === current;
  if (before.kind === "agent" && current.kind === "agent")
    return before.instanceId === current.instanceId;
  if (before.kind === "human" && current.kind === "human")
    return (before.personId ?? before.personName) === (current.personId ?? current.personName);
  return false;
}

function indexNodes(graph: TeamGraphSnapshot): Map<string, TeamGraphNode> {
  const nodes = new Map<string, TeamGraphNode>();
  for (const node of graph.nodes) {
    if (typeof node.id !== "string" || !node.id.trim() || nodes.has(node.id))
      refuse("组织快照存在缺失或重复的岗位标识，请重新确认。");
    nodes.set(node.id, node);
  }
  return nodes;
}

function toolPolicy(node: TeamGraphNode): string {
  if (node.allowedTools === null) return "";
  if (node.allowedTools === undefined) return node.tools.trim();
  return node.allowedTools.join(", ").trim() || "无工具";
}

function toolsWithin(policy: string, tools: string): boolean {
  if (!policy || tools === "无工具" || tools === policy) return true;
  if (!tools) return false;
  if (policy === "读写文件" && tools === "读取文件") return true;
  const allowed = new Set(policy.split(/[,，]/).map((tool) => tool.trim()));
  return tools.split(/[,，]/).every((tool) => allowed.has(tool.trim()));
}

function tokenPolicy(node: TeamGraphNode, step: WorkflowStep): number | null {
  const limit = node.tokenLimit === undefined ? node.tokens : node.tokenLimit;
  if (limit !== null && (!Number.isSafeInteger(limit) || limit <= 0))
    refuse(`「${step.title}」的组织 Token 上限无效，请重新确认。`, step.id);
  return limit;
}

function stepLimits(step: WorkflowStep, before: TeamGraphNode, current: TeamGraphNode) {
  const tokens = step.config.tokens;
  if (!Number.isSafeInteger(tokens) || tokens <= 0)
    refuse(`「${step.title}」的 Token 上限无效，请重新确认。`, step.id);
  const previousLimit = tokenPolicy(before, step);
  const currentLimit = tokenPolicy(current, step);
  if (
    (previousLimit !== null && tokens > previousLimit) ||
    (currentLimit !== null && tokens > currentLimit)
  )
    refuse(`「${step.title}」的 Token 上限不符合当前组织约束。`, step.id);
  const tools = step.config.tools.trim() || toolPolicy(before);
  if (!toolsWithin(toolPolicy(before), tools) || !toolsWithin(toolPolicy(current), tools))
    refuse(`「${step.title}」的工具配置不符合当前组织约束。`, step.id);
  for (const node of [before, current]) {
    const models = node.allowedModels ?? (node.model.trim() ? [node.model] : []);
    if (models.length && !models.includes(step.config.model))
      refuse(`「${step.title}」的模型不符合当前组织约束。`, step.id);
  }
  const limits: Array<{ kind: string; value: string }> = [];
  if (tokens !== Number.MAX_SAFE_INTEGER || previousLimit !== null || currentLimit !== null)
    limits.push({ kind: "token", value: String(tokens) });
  if (tools) limits.push({ kind: "tool", value: tools });
  return limits;
}

export function workflowDispatchForm(
  version: Pick<WorkflowVersionRecord, "name" | "description" | "inputFields">,
): WorkflowDispatchDefinition["form"] {
  if (
    version.inputFields.some(
      (field) => typeof field.key !== "string" || !fieldKeyPattern.test(field.key),
    )
  )
    throw new WorkflowDispatchUnsupported({
      message: "派发输入字段标识须由字母开头，只能包含字母、数字、连字符和下划线。",
    });
  if (new Set(version.inputFields.map((field) => field.key)).size !== version.inputFields.length)
    refuse("派发输入字段标识不能重复，请重新确认。");
  return {
    title: version.name,
    description: version.description,
    fields: version.inputFields.map((field) => ({
      id: field.key,
      label: field.label,
      kind: field.kind,
      required: field.required,
      help: field.description,
    })),
  };
}

export function workflowDispatchStepIds(
  version: Pick<WorkflowVersionRecord, "steps" | "inputFields">,
) {
  const used = new Set(version.inputFields.map((field) => field.key));
  const ordered = [
    ...version.steps.filter((step) => step.mode === "execution"),
    ...version.steps.filter((step) => step.mode === "humanReview"),
  ];
  return new Map(
    ordered.map((step, index) => {
      let id = /^[A-Za-z][A-Za-z0-9_]*$/.test(step.id) ? step.id : `step_${index + 1}`;
      while (used.has(id)) id += "_";
      used.add(id);
      return [step.id, id] as const;
    }),
  );
}

export function workflowDispatchDefinition(
  version: WorkflowVersionRecord,
  currentGraph?: TeamGraphSnapshot,
): WorkflowDispatchDefinition {
  if (!version.projectId || !version.versionId || !version.teamGraph?.teamId)
    throw new WorkflowDispatchUnsupported({
      message: "该历史版本没有项目或组织快照，请重新确认。",
    });
  const form = workflowDispatchForm(version);
  const graph = currentGraph ?? version.teamGraph;
  if (!graph.teamId || graph.teamId !== version.teamGraph.teamId)
    refuse("当前组织与历史版本不属于同一团队，请重新确认。");
  const reviews = version.steps.filter((step) => step.mode === "humanReview");
  const execution = version.steps.filter((step) => step.mode === "execution");
  if (!version.steps.length) refuse("工作流没有步骤，请重新确认。");
  const steps = new Map<string, WorkflowStep>();
  for (const step of version.steps) {
    if (typeof step.id !== "string" || !step.id.trim() || steps.has(step.id))
      refuse("工作流存在缺失或重复的步骤标识，请重新确认。");
    steps.set(step.id, step);
  }
  for (const step of version.steps) {
    if (step.dependsOn.some((id) => !steps.has(id)))
      refuse(`「${step.title}」依赖的步骤不存在，请重新确认。`, step.id);
  }
  const problem = findGraphProblems(version.steps)[0];
  if (problem)
    refuse(problem.message, problem.target.kind === "step" ? problem.target.id : undefined);
  const ancestors = (stepId: string): Set<string> => {
    const found = new Set<string>();
    const visit = (id: string): void => {
      for (const dependency of steps.get(id)!.dependsOn) {
        if (found.has(dependency)) continue;
        found.add(dependency);
        visit(dependency);
      }
    };
    visit(stepId);
    return found;
  };
  const fields = new Set(version.inputFields.map((field) => field.key));
  for (const step of version.steps) {
    const upstream = ancestors(step.id);
    for (const ref of step.config.inputRefs) {
      if (ref.kind === "dispatch" ? !fields.has(ref.fieldKey) : !upstream.has(ref.stepId))
        refuse(`「${step.title}」引用的输入不存在或不是上游产出，请重新确认。`, step.id);
    }
  }
  const previousNodes = indexNodes(version.teamGraph);
  const nodes = indexNodes(graph);
  const checked = new Set<string>();
  const visiting = new Set<string>();
  const checkMember = (nodeId: string, step?: WorkflowStep): void => {
    if (checked.has(nodeId)) return;
    const before = previousNodes.get(nodeId);
    const current = nodes.get(nodeId);
    if (!before || !current)
      refuse(`「${step?.title ?? nodeId}」的岗位或上级岗位已不存在，请重新确认。`, step?.id);
    if (visiting.has(nodeId)) refuse("组织快照存在成环的上级关系，请重新确认。", step?.id);
    visiting.add(nodeId);
    if (
      before.parents.length !== current.parents.length ||
      new Set(before.parents).size !== before.parents.length ||
      new Set(current.parents).size !== current.parents.length ||
      before.parents.some((parent) => !current.parents.includes(parent))
    )
      refuse(`「${step?.title ?? current.name}」的岗位路径已变更，请修订并重新确认。`, step?.id);
    if (!sameBinding(before.binding, current.binding))
      refuse(`「${step?.title ?? current.name}」的人员或 Agent 绑定已变更，请重新确认。`, step?.id);
    for (const parent of before.parents) checkMember(parent, step);
    visiting.delete(nodeId);
    checked.add(nodeId);
  };
  for (const step of version.steps) {
    checkMember(step.ownerId, step);
    if (
      nodes.get(step.ownerId)!.type === "capability" ||
      previousNodes.get(step.ownerId)!.type === "capability"
    )
      refuse(`「${step.title}」的执行或评审成员必须是岗位，不能是能力节点。`, step.id);
    const binding = nodes.get(step.ownerId)!.binding;
    if (
      step.mode === "execution"
        ? binding?.kind !== "agent" || !binding.instanceId
        : binding?.kind !== "human" || !(binding.personId || binding.personName.trim())
    )
      refuse(`「${step.title}」未绑定可用的执行或评审成员。`, step.id);
  }
  if (version.memberIds !== undefined) {
    for (const memberId of version.memberIds) checkMember(memberId);
    const pool = new Set(candidatePool(graph, version.memberIds).map((entry) => entry.node.id));
    for (const step of version.steps) {
      if (!pool.has(step.ownerId))
        refuse(`「${step.title}」的负责人不在流程成员范围内，请重新确认。`, step.id);
    }
  }
  for (const rule of applicableReviewRules(graph, version.name)) {
    const reviewed = execution.filter((step) => step.ownerId === rule.ownerNodeId);
    if (
      reviewed.length &&
      !reviews.some(
        (review) =>
          review.ownerId === rule.reviewerNodeId &&
          reviewed.every((step) => ancestors(review.id).has(step.id)),
      )
    )
      refuse(
        `「${reviewed[0]!.title}」缺少当前组织要求的人工必审，请修订并重新确认。`,
        reviewed[0]!.id,
      );
  }
  const wireIds = workflowDispatchStepIds(version);
  const producer = execution.find((step) => step.config.producesDeliverable);
  const snapshot: WorkflowDispatchDefinition["snapshot"] = {
    ...(producer && {
      deliverableStepId: wireIds.get(producer.id)!,
      deliverable: version.deliverable,
    }),
    workflowVersionId: version.versionId,
    projectId: version.projectId,
    teamId: graph.teamId,
    organizationRevision: graph.revision,
    steps: execution.map((step) => {
      const binding = nodes.get(step.ownerId)?.binding;
      if (binding?.kind !== "agent")
        throw new WorkflowDispatchUnsupported({
          message: `「${step.title}」未绑定可执行的 Agent。`,
        });
      const dependsOn = [
        ...new Set([
          ...step.dependsOn,
          ...step.config.inputRefs.flatMap((ref) => (ref.kind === "step" ? [ref.stepId] : [])),
        ]),
      ].map((id) => wireIds.get(id)!);
      return {
        id: wireIds.get(step.id)!,
        name: step.title,
        agentInstanceId: binding.instanceId,
        ...(producer && {
          roleName: nodes.get(step.ownerId)!.name,
          expectedOutput: step.id === producer.id ? version.deliverable : step.config.outputLabel,
        }),
        model: step.config.model,
        brief: [
          step.config.prompt,
          ...step.config.inputRefs.map(
            (ref) => `{${ref.kind === "dispatch" ? ref.fieldKey : wireIds.get(ref.stepId)}}`,
          ),
        ].join("\n"),
        dependsOn,
      };
    }),
    hardLimits: execution.flatMap((step) =>
      stepLimits(step, previousNodes.get(step.ownerId)!, nodes.get(step.ownerId)!).map((limit) => ({
        ...limit,
        stepId: wireIds.get(step.id)!,
      })),
    ),
  };
  const mappedReviews = reviews.map((reviewStep) => {
    const binding = nodes.get(reviewStep.ownerId)!.binding;
    if (binding?.kind !== "human" || !binding.personId?.trim())
      refuse(
        `「${reviewStep.title}」缺少可用于评审面板的人员标识，请重新绑定并确认。`,
        reviewStep.id,
      );
    const primary =
      reviewStep.dependsOn.find((id) => steps.get(id)!.mode === "execution") ??
      [...ancestors(reviewStep.id)].find((id) => steps.get(id)!.mode === "execution") ??
      reviewStep.id;
    return {
      id: wireIds.get(reviewStep.id)!,
      title: reviewStep.title,
      stepId: wireIds.get(primary)!,
      dependsOn: reviewStep.dependsOn.map((id) => wireIds.get(id)!),
      reviewerId: binding.personId,
      ownerNodeId: reviewStep.ownerId,
    };
  });
  if (
    reviews.length === 1 &&
    reviews[0]!.dependsOn.length === 1 &&
    steps.get(reviews[0]!.dependsOn[0]!)!.mode === "execution" &&
    !version.steps.some((step) => step.dependsOn.includes(reviews[0]!.id))
  ) {
    const { title, stepId, reviewerId, ownerNodeId } = mappedReviews[0]!;
    snapshot.review = { title, stepId, reviewerId, ownerNodeId };
  } else if (mappedReviews.length) {
    snapshot.reviews = mappedReviews;
  }
  return { form, snapshot };
}
