import { describe, expect, it } from "vite-plus/test";
import { confirmProblems } from "./validation.ts";
import type {
  TeamGraphSnapshot,
  WorkflowDraft,
  WorkflowStep,
} from "../../../workbench-contracts/src/workflow/types.ts";

function node(
  id: string,
  overrides: Partial<TeamGraphSnapshot["nodes"][number]> = {},
): TeamGraphSnapshot["nodes"][number] {
  return {
    id,
    name: id,
    parents: [],
    binding: { kind: "agent", instanceId: `${id}-agent`, agentName: "codex" },
    tools: "读取文件",
    tokens: 8000,
    model: "Claude Sonnet",
    reviewRules: [],
    ...overrides,
  };
}

const graph: TeamGraphSnapshot = {
  teamId: "team-1",
  teamName: "招聘运营",
  revision: 3,
  nodes: [
    node("hr", {
      name: "HR 总管",
      binding: { kind: "human", personName: "王总" },
      tokens: 4000,
      tools: "读取文件",
      reviewRules: [],
    }),
    node("od", { name: "OD", parents: ["hr"] }),
  ],
};

function step(overrides: Partial<WorkflowStep> = {}): WorkflowStep {
  return {
    id: "s1",
    title: "明确岗位审核标准",
    ownerId: "od",
    mode: "execution",
    dependsOn: [],
    position: { x: 0, y: 0 },
    config: {
      prompt: "根据岗位要求拆解可核对审核标准。",
      inputRefs: [],
      outputKey: "标准",
      outputLabel: "岗位标准",
      producesDeliverable: (overrides.id ?? "s1") === "s1" && overrides.mode !== "humanReview",
      tools: "读取文件",
      tokens: 6000,
      model: "Claude Sonnet",
    },
    ...overrides,
  };
}

function draft(
  overrides: Partial<WorkflowDraft> = {},
  steps: WorkflowStep[] = [step()],
): WorkflowDraft {
  return {
    id: "wf-1",
    revision: 1,
    name: "简历审核",
    description: "我想审核一批研发岗简历。",
    status: "draft",
    inputFields: [
      { key: "position", label: "岗位", kind: "shortText", required: true, description: "" },
    ],
    deliverable: "经复核的审核建议",
    memberIds: ["od"],
    steps,
    baseVersionNumber: null,
    lastConfirmedVersionNumber: null,
    lastConfirmedRevision: null,
    ...overrides,
  };
}

const graphWithRule: TeamGraphSnapshot = {
  ...graph,
  nodes: graph.nodes.map((candidate) =>
    candidate.id === "od"
      ? { ...candidate, reviewRules: [{ reviewerNodeId: "hr", taskTypeKeywords: ["简历审核"] }] }
      : candidate,
  ),
};

describe("confirm validation", () => {
  it("allows provider defaults and optional narrowing without inventing a tool allowlist", () => {
    const current = structuredClone(graph);
    Object.assign(current.nodes[1]!, { tools: "", allowedTools: null });
    for (const tools of ["", "无工具", "read"]) {
      const configured = step();
      configured.config.tools = tools;
      expect(confirmProblems(draft({}, [configured]), current)).toEqual([]);
    }
  });

  it("passes a complete workflow with no problems", () => {
    expect(confirmProblems(draft(), graph)).toEqual([]);
    expect(confirmProblems(draft({}, [step({}), step({})]), graph)).toContainEqual(
      expect.objectContaining({ code: "graph.invalidStepId" }),
    );
  });

  it("confirms without any runtime condition: offline agents, absent materials or a missing directory never block (D01)", () => {
    // None of these exist on the confirm path: no agent health, no dispatch
    // materials and no working directory are even accepted as inputs.
    const codes = confirmProblems(draft({}, [step({ ownerId: "od" })]), graph).map(
      (problem) => problem.code,
    );
    expect(codes).toEqual([]);
    expect(codes).not.toContain("agent.unavailable");
  });

  it("requires a name, a description, a deliverable and at least one input field", () => {
    const problems = confirmProblems(
      draft({ name: " ", description: "", deliverable: "", inputFields: [] }),
      graph,
    );
    expect(problems.map((problem) => problem.code)).toEqual([
      "workflow.name.required",
      "workflow.description.required",
      "workflow.deliverable.required",
      "workflow.inputFields.invalid",
    ]);
  });

  it("rejects duplicate or empty input field keys and labels", () => {
    const problems = confirmProblems(
      draft({
        inputFields: [
          { key: "a", label: "", kind: "shortText", required: true, description: "" },
          { key: "a", label: "岗位", kind: "file", required: false, description: "" },
          { key: "", label: "简历", kind: "file", required: false, description: "" },
        ],
      }),
      graph,
    );
    expect(problems.map((problem) => problem.code)).toEqual([
      "workflow.inputFields.invalid",
      "workflow.inputFields.duplicateKey",
      "workflow.inputFields.invalid",
    ]);
  });

  it("requires step titles, pool membership and a completed binding before confirm", () => {
    const unbound = {
      ...graph,
      nodes: graph.nodes.map((candidate) =>
        candidate.id === "od" ? { ...candidate, binding: null } : candidate,
      ),
    };
    const problems = confirmProblems(
      draft({}, [
        step({ title: " ", ownerId: "outsider" }),
        step({ id: "s2", title: "未绑定步骤", ownerId: "od" }),
      ]),
      unbound,
    );
    expect(problems.map((problem) => problem.code)).toEqual([
      "step.title.required",
      "step.owner.notInPool",
      "step.owner.unbound",
    ]);
  });

  it("requires a human binding for 人工必审 steps", () => {
    const problems = confirmProblems(draft({}, [step({ mode: "humanReview" })]), graph);
    expect(problems.map((problem) => problem.code)).toEqual([
      "workflow.deliverable.producer",
      "step.review.needsHuman",
    ]);
    expect(
      confirmProblems(
        draft({}, [
          step({
            ownerId: "hr",
            mode: "humanReview",
            config: { ...step().config, tokens: 3000, producesDeliverable: false },
          }),
        ]),
        graph,
      ),
    ).toEqual([expect.objectContaining({ code: "workflow.deliverable.producer" })]);
    for (const binding of [
      { kind: "human", personName: " " } as const,
      { kind: "human", personName: "", personId: "reviewer-id" } as const,
    ]) {
      const current = {
        ...graph,
        nodes: graph.nodes.map((candidate) =>
          candidate.id === "od" ? { ...candidate, binding } : candidate,
        ),
      };
      expect(
        confirmProblems(draft({}, [step({ mode: "humanReview" })]), current).map(
          (problem) => problem.code,
        ),
      ).toEqual(
        binding.personId
          ? ["workflow.deliverable.producer"]
          : ["workflow.deliverable.producer", "step.review.needsHuman"],
      );
    }
  });

  it.each([
    { kind: "human", personName: "Reviewer" } as const,
    { kind: "agent", instanceId: "", agentName: "codex" } as const,
  ])("requires an Agent instance for execution with binding $kind", (binding) => {
    const current = {
      ...graph,
      nodes: graph.nodes.map((candidate) =>
        candidate.id === "od" ? { ...candidate, binding } : candidate,
      ),
    };
    expect(confirmProblems(draft(), current).map((problem) => problem.code)).toEqual([
      "step.execution.needsAgent",
    ]);
  });

  it.each(["execution", "humanReview"] as const)("rejects capability owners for %s", (mode) => {
    const current: TeamGraphSnapshot = {
      ...graph,
      nodes: graph.nodes.map((candidate) =>
        candidate.id === "od"
          ? {
              ...candidate,
              type: "capability",
              binding:
                mode === "humanReview"
                  ? { kind: "human", personName: "Reviewer" }
                  : candidate.binding,
            }
          : candidate,
      ),
    };
    expect(
      confirmProblems(draft({}, [step({ mode })]), current).map((problem) => problem.code),
    ).toEqual(
      mode === "humanReview"
        ? ["workflow.deliverable.producer", "step.owner.notRole"]
        : ["step.owner.notRole"],
    );
  });

  it("narrows tools, model and the positive token hard limit to the org node", () => {
    const problems = confirmProblems(
      draft({}, [
        step({ config: { ...step().config, tools: "读写文件", model: "GPT-5.4", tokens: 0 } }),
      ]),
      graph,
    );
    expect(problems.map((problem) => problem.code)).toEqual([
      "step.tokens.invalid",
      "step.tools.exceedsOrg",
      "step.model.exceedsOrg",
    ]);
  });

  it("rejects tokens above the org node even for an otherwise valid step", () => {
    const problems = confirmProblems(
      draft({}, [step({ config: { ...step().config, tokens: 8001 } })]),
      graph,
    );
    expect(problems.map((problem) => problem.code)).toEqual(["step.tokens.invalid"]);
  });

  it("requires step inputs to resolve to a dispatch field or an upstream step output", () => {
    const first = step({ id: "a", config: { ...step().config, inputRefs: [], outputKey: "标准" } });
    const second = step({
      id: "b",
      dependsOn: ["a"],
      config: {
        ...step().config,
        producesDeliverable: false,
        inputRefs: [
          { kind: "dispatch", fieldKey: "missing" },
          { kind: "step", stepId: "ghost" },
        ],
      },
    });
    const forward = step({
      id: "c",
      config: {
        ...step().config,
        producesDeliverable: false,
        inputRefs: [{ kind: "step", stepId: "d" }],
      },
    });
    const later = step({ id: "d", dependsOn: ["c"] });
    const problems = confirmProblems(draft({}, [second, first, forward, later]), graph);
    expect(problems.map((problem) => problem.code)).toEqual([
      "step.input.unresolved",
      "step.input.unresolved",
      "step.input.unresolved",
    ]);
  });

  it("requires exactly one execution step to produce the formal deliverable", () => {
    const missing = step({ id: "another-step" });
    const duplicate = step({ id: "another-step", config: step().config });
    for (const steps of [[missing], [step(), duplicate]]) {
      expect(confirmProblems(draft({}, steps), graph)).toContainEqual(
        expect.objectContaining({ code: "workflow.deliverable.producer" }),
      );
    }
  });

  it("requires an output key on every step", () => {
    const problems = confirmProblems(
      draft({}, [step({ config: { ...step().config, outputKey: " " } })]),
      graph,
    );
    expect(problems.map((problem) => problem.code)).toEqual(["step.output.required"]);
  });

  it("reports graph problems alongside step problems", () => {
    const problems = confirmProblems(
      draft({}, [step({ id: "a", dependsOn: ["b"] }), step({ id: "b", dependsOn: ["a"] })]),
      graph,
    );
    expect(problems.map((problem) => problem.code)).toContain("graph.cycle");
  });

  it("enforces a matching review policy: the reviewer must hold a humanReview step downstream of every reviewed step", () => {
    // Missing review step entirely.
    expect(confirmProblems(draft(), graphWithRule).map((problem) => problem.code)).toEqual([
      "policy.review.unmet",
    ]);
    // Review step present but not downstream of the OD step.
    const misplaced = draft({}, [
      step({ id: "od-step", ownerId: "od", config: step().config }),
      step({
        id: "hr-step",
        ownerId: "hr",
        mode: "humanReview",
        config: { ...step().config, inputRefs: [], tokens: 3000, producesDeliverable: false },
      }),
    ]);
    expect(confirmProblems(misplaced, graphWithRule).map((problem) => problem.code)).toEqual([
      "policy.review.unmet",
    ]);
    // Review step downstream of every reviewed step satisfies the policy.
    const ok = draft({}, [
      step({ id: "od-step", ownerId: "od", config: { ...step().config, inputRefs: [] } }),
      step({
        id: "hr-step",
        ownerId: "hr",
        mode: "humanReview",
        dependsOn: ["od-step"],
        config: {
          ...step().config,
          inputRefs: [{ kind: "step", stepId: "od-step" }],
          producesDeliverable: false,
          tokens: 3000,
        },
      }),
    ]);
    expect(confirmProblems(ok, graphWithRule)).toEqual([]);
  });

  it("requires downstream consumers to wait for the applicable human gate", () => {
    const current = structuredClone(graphWithRule);
    current.nodes.push(node("writer"));
    const reviewed = step();
    const gate = step({
      id: "gate",
      ownerId: "hr",
      mode: "humanReview",
      dependsOn: [reviewed.id],
      config: { ...step().config, tokens: 3000, producesDeliverable: false },
    });
    const writer = step({ id: "writer-step", ownerId: "writer", dependsOn: [reviewed.id] });
    const task = draft({ memberIds: ["od", "writer"] }, [reviewed, gate, writer]);
    expect(confirmProblems(task, current).map((problem) => problem.code)).toEqual([
      "policy.review.unmet",
    ]);
    writer.dependsOn.push(gate.id);
    expect(confirmProblems(task, current)).toEqual([]);
  });

  it("ignores review rules whose task-type keywords do not match the workflow name", () => {
    const other = draft({ name: "薪酬核算" });
    expect(confirmProblems(other, graph)).toEqual([]);
  });
});
