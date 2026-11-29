import { describe, expect, it } from "vite-plus/test";
import type { WorkflowVersionRecord } from "../../../workbench-contracts/src/workflow/types.ts";
import { workflowDispatchDefinition, workflowDispatchForm } from "./dispatch.ts";

function version(): WorkflowVersionRecord {
  return {
    workflowId: "workflow",
    versionId: "workflow/v1",
    versionNumber: 1,
    projectId: "project",
    name: "Review",
    description: "Review candidates",
    deliverable: "Report",
    confirmedAt: "2026-11-29T00:00:00Z",
    confirmedBy: "admin",
    teamGraph: {
      teamId: "team",
      teamName: "Team",
      revision: 1,
      nodes: [
        {
          id: "agent",
          name: "Agent",
          parents: [],
          binding: { kind: "agent", instanceId: "codex", agentName: "Codex" },
          tools: "read",
          tokens: 4000,
          model: "model",
          reviewRules: [],
        },
      ],
    },
    inputFields: [
      {
        key: "position",
        label: "Position",
        kind: "shortText",
        required: true,
        description: "Role",
      },
    ],
    steps: ["first", "second", "third"].map((id, index) => ({
      id,
      title: id,
      ownerId: "agent",
      mode: "execution",
      position: { x: 0, y: 0 },
      dependsOn: index ? [index === 1 ? "first" : "second"] : [],
      config: {
        prompt: "Review",
        inputRefs:
          index === 2
            ? [{ kind: "step", stepId: "first" }]
            : [{ kind: "dispatch", fieldKey: "position" }],
        outputKey: `${id}Output`,
        outputLabel: "Report",
        tools: "read",
        tokens: 4000,
        model: "model",
      },
    })),
  };
}

describe("confirmed workflow dispatch handoff", () => {
  it("makes transitive referenced outputs available to the executor's direct dependency resolver", () => {
    const confirmed = version();
    expect(workflowDispatchDefinition(confirmed).snapshot.steps[2]).toMatchObject({
      brief: "Review\n{first}",
      dependsOn: ["second", "first"],
    });
    expect(confirmed.steps[2]?.dependsOn).toEqual(["second"]);
    confirmed.steps[0]!.id = "gen-1";
    confirmed.steps[1]!.dependsOn = ["gen-1"];
    confirmed.steps[2]!.config.inputRefs = [{ kind: "step", stepId: "gen-1" }];
    const generated = workflowDispatchDefinition(confirmed).snapshot;
    const upstreamId = generated.steps[0]!.id;
    expect(upstreamId).toMatch(/^[A-Za-z][A-Za-z0-9_]*$/);
    expect(generated.steps[2]!.brief).toContain(`{${upstreamId}}`);
    expect(generated.steps[2]!.dependsOn).toContain(upstreamId);
  });

  it("refuses forms and review graphs the production executor cannot represent", () => {
    const confirmed = version();
    confirmed.inputFields[0]!.key = "not a field id";
    expect(() => workflowDispatchDefinition(confirmed)).toThrow();
    const unsupported = version();
    unsupported.steps[1]!.mode = "humanReview";
    expect(() => workflowDispatchDefinition(unsupported)).toThrow("末尾人工评审");
    expect(workflowDispatchForm(unsupported).fields).toEqual([
      { id: "position", label: "Position", kind: "shortText", required: true, help: "Role" },
    ]);
  });
});
