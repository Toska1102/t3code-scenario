import type { WorkflowVersionRecord } from "../../../workbench-contracts/src/workflow/types.ts";
import * as Schema from "effect/Schema";
import type { WorkflowDispatchDefinition } from "../../../workbench-contracts/src/workflow/dispatch.ts";

export class WorkflowDispatchUnsupported extends Schema.TaggedError<WorkflowDispatchUnsupported>()(
  "WorkflowDispatchUnsupported",
  { message: Schema.String },
) {}

export function workflowDispatchForm(
  version: WorkflowVersionRecord,
): WorkflowDispatchDefinition["form"] {
  if (version.inputFields.some((field) => !/^[A-Za-z][A-Za-z0-9_]*$/.test(field.key)))
    throw new WorkflowDispatchUnsupported({
      message: "派发输入字段标识须由字母开头，只能包含字母、数字和下划线。",
    });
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

export function workflowDispatchDefinition(
  version: WorkflowVersionRecord,
): WorkflowDispatchDefinition {
  if (!version.projectId || !version.versionId || !version.teamGraph?.teamId)
    throw new WorkflowDispatchUnsupported({
      message: "该历史版本没有项目或组织快照，请重新确认。",
    });
  const reviews = version.steps.filter((step) => step.mode === "humanReview");
  const execution = version.steps.filter((step) => step.mode === "execution");
  if (
    reviews.length > 1 ||
    reviews.some((step) => step.dependsOn.length !== 1) ||
    execution.some((step) =>
      step.dependsOn.some((id) => reviews.some((review) => review.id === id)),
    )
  )
    throw new WorkflowDispatchUnsupported({
      message: "当前派发执行器仅支持一个末尾人工评审，请调整流程后重新确认。",
    });
  const nodes = new Map(version.teamGraph.nodes.map((node) => [node.id, node]));
  const usedIds = new Set(version.inputFields.map((field) => field.key));
  const wireIds = new Map<string, string>();
  for (const [index, step] of execution.entries()) {
    let id = /^[A-Za-z][A-Za-z0-9_]*$/.test(step.id) ? step.id : `step_${index + 1}`;
    while (usedIds.has(id)) id += "_";
    usedIds.add(id);
    wireIds.set(step.id, id);
  }
  const snapshot: WorkflowDispatchDefinition["snapshot"] = {
    workflowVersionId: version.versionId,
    projectId: version.projectId,
    teamId: version.teamGraph.teamId,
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
    hardLimits: execution.flatMap((step) => [
      { kind: "token", value: String(step.config.tokens), stepId: wireIds.get(step.id)! },
      { kind: "tool", value: step.config.tools, stepId: wireIds.get(step.id)! },
    ]),
  };
  if (reviews[0])
    snapshot.review = { title: reviews[0].title, stepId: wireIds.get(reviews[0].dependsOn[0]!)! };
  return { form: workflowDispatchForm(version), snapshot };
}
