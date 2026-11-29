import { describe, expect, it } from "vite-plus/test";
import type {
  TeamGraphSnapshot,
  WorkflowVersionRecord,
} from "../../../workbench-contracts/src/workflow/types.ts";
import {
  WorkflowDispatchUnsupported,
  workflowDispatchDefinition,
  workflowDispatchForm,
} from "./dispatch.ts";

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

function unconstrainedVersion(): WorkflowVersionRecord {
  const confirmed = version();
  Object.assign(confirmed.teamGraph!.nodes[0]!, {
    tools: "",
    allowedTools: null,
    tokens: Number.MAX_SAFE_INTEGER,
    tokenLimit: null,
  });
  for (const step of confirmed.steps) {
    step.config.tokens = Number.MAX_SAFE_INTEGER;
    step.config.tools = "";
  }
  return confirmed;
}

function reviewedVersion(): WorkflowVersionRecord {
  const confirmed = version();
  confirmed.memberIds = ["agent", "reviewer"];
  confirmed.teamGraph!.nodes.push({
    id: "reviewer",
    name: "Reviewer",
    parents: [],
    binding: { kind: "human", personId: "person", personName: "Reviewer" },
    tools: "",
    tokens: Number.MAX_SAFE_INTEGER,
    tokenLimit: null,
    model: "",
    reviewRules: [],
  });
  confirmed.steps.push({
    ...structuredClone(confirmed.steps[2]!),
    id: "review",
    title: "Final review",
    ownerId: "reviewer",
    mode: "humanReview",
    dependsOn: ["third"],
    config: {
      ...structuredClone(confirmed.steps[2]!.config),
      inputRefs: [{ kind: "step", stepId: "third" }],
    },
  });
  return confirmed;
}

describe("confirmed workflow dispatch handoff", () => {
  it("represents an execution to review to execution chain without bypassing the review", () => {
    const confirmed = reviewedVersion();
    const [first, second, , review] = confirmed.steps;
    review!.dependsOn = ["first"];
    review!.config.inputRefs = [{ kind: "step", stepId: "first" }];
    second!.dependsOn = ["review"];
    second!.config.inputRefs = [{ kind: "step", stepId: "review" }];
    confirmed.steps = [first!, review!, second!];
    const snapshot = workflowDispatchDefinition(confirmed).snapshot;
    expect(snapshot).toMatchObject({
      steps: [
        { id: "first", dependsOn: [] },
        { id: "second", dependsOn: ["review"], brief: "Review\n{review}" },
      ],
      reviews: [
        {
          id: "review",
          title: "Final review",
          stepId: "first",
          dependsOn: ["first"],
          reviewerId: "person",
          ownerNodeId: "reviewer",
        },
      ],
      hardLimits: [
        { kind: "token", value: "4000", stepId: "first" },
        { kind: "tool", value: "read", stepId: "first" },
        { kind: "token", value: "4000", stepId: "second" },
        { kind: "tool", value: "read", stepId: "second" },
      ],
    });
    expect(snapshot).not.toHaveProperty("review");
  });

  it("preserves every direct execution dependency when a review joins parallel branches", () => {
    const confirmed = reviewedVersion();
    const [first, second, , review] = confirmed.steps;
    second!.dependsOn = [];
    review!.dependsOn = ["first", "second"];
    review!.config.inputRefs = [
      { kind: "step", stepId: "first" },
      { kind: "step", stepId: "second" },
    ];
    confirmed.steps = [first!, second!, review!];
    expect(workflowDispatchDefinition(confirmed).snapshot).toMatchObject({
      reviews: [
        {
          id: "review",
          title: "Final review",
          stepId: "first",
          dependsOn: ["first", "second"],
          reviewerId: "person",
          ownerNodeId: "reviewer",
        },
      ],
    });
  });

  it("keeps independent review nodes and their designated reviewers distinct", () => {
    const confirmed = reviewedVersion();
    const [first, second, , review] = confirmed.steps;
    second!.dependsOn = [];
    review!.dependsOn = ["first"];
    review!.config.inputRefs = [{ kind: "step", stepId: "first" }];
    const otherReview = structuredClone(review!);
    Object.assign(otherReview, {
      id: "other_review",
      ownerId: "other_reviewer",
      title: "Other review",
      dependsOn: ["second"],
    });
    otherReview.config.inputRefs = [{ kind: "step", stepId: "second" }];
    confirmed.teamGraph!.nodes.push({
      ...structuredClone(confirmed.teamGraph!.nodes[1]!),
      id: "other_reviewer",
      binding: { kind: "human", personId: "other_person", personName: "Other reviewer" },
    });
    confirmed.memberIds!.push("other_reviewer");
    confirmed.steps = [first!, second!, review!, otherReview];
    expect(workflowDispatchDefinition(confirmed).snapshot).toMatchObject({
      reviews: [
        {
          id: "review",
          title: "Final review",
          stepId: "first",
          dependsOn: ["first"],
          reviewerId: "person",
          ownerNodeId: "reviewer",
        },
        {
          id: "other_review",
          title: "Other review",
          stepId: "second",
          dependsOn: ["second"],
          reviewerId: "other_person",
          ownerNodeId: "other_reviewer",
        },
      ],
    });
  });

  it("supports review to review dependencies and retains the executable output being reviewed", () => {
    const confirmed = reviewedVersion();
    const [first, , , review] = confirmed.steps;
    review!.dependsOn = ["first"];
    review!.config.inputRefs = [{ kind: "step", stepId: "first" }];
    const followup = structuredClone(review!);
    Object.assign(followup, { id: "followup", title: "Follow-up review", dependsOn: ["review"] });
    followup.config.inputRefs = [{ kind: "step", stepId: "review" }];
    confirmed.steps = [first!, review!, followup];
    expect(workflowDispatchDefinition(confirmed).snapshot).toMatchObject({
      reviews: [
        {
          id: "review",
          title: "Final review",
          stepId: "first",
          dependsOn: ["first"],
          reviewerId: "person",
          ownerNodeId: "reviewer",
        },
        {
          id: "followup",
          title: "Follow-up review",
          stepId: "first",
          dependsOn: ["review"],
          reviewerId: "person",
          ownerNodeId: "reviewer",
        },
      ],
    });
  });

  it("uses the review's own ID when it has no executable upstream", () => {
    const confirmed = reviewedVersion();
    const [first, , , review] = confirmed.steps;
    review!.dependsOn = [];
    review!.config.inputRefs = [{ kind: "dispatch", fieldKey: "position" }];
    first!.dependsOn = ["review"];
    first!.config.inputRefs = [{ kind: "step", stepId: "review" }];
    confirmed.steps = [review!, first!];
    expect(workflowDispatchDefinition(confirmed).snapshot).toMatchObject({
      steps: [{ id: "first", dependsOn: ["review"] }],
      reviews: [{ id: "review", stepId: "review", dependsOn: [] }],
    });
  });

  it("represents a nonempty review-only DAG with self fallback targets", () => {
    const confirmed = reviewedVersion();
    const review = confirmed.steps[3]!;
    review.dependsOn = [];
    review.config.inputRefs = [{ kind: "dispatch", fieldKey: "position" }];
    const followup = structuredClone(review);
    followup.id = "followup";
    followup.dependsOn = ["review"];
    followup.config.inputRefs = [{ kind: "step", stepId: "review" }];
    confirmed.steps = [review, followup];
    expect(workflowDispatchDefinition(confirmed).snapshot).toMatchObject({
      steps: [],
      hardLimits: [],
      reviews: [
        { id: "review", stepId: "review", dependsOn: [] },
        { id: "followup", stepId: "followup", dependsOn: ["review"] },
      ],
    });
  });

  it("wires generated review IDs and input references without colliding with form fields", () => {
    const confirmed = reviewedVersion();
    const [first, second, , review] = confirmed.steps;
    confirmed.inputFields[0]!.key = "review";
    first!.config.inputRefs = [{ kind: "dispatch", fieldKey: "review" }];
    review!.id = "generated-review";
    review!.dependsOn = ["first"];
    review!.config.inputRefs = [{ kind: "step", stepId: "first" }];
    second!.dependsOn = ["generated-review"];
    second!.config.inputRefs = [
      { kind: "step", stepId: "generated-review" },
      { kind: "step", stepId: "first" },
    ];
    const final = structuredClone(review!);
    final.id = "review";
    final.dependsOn = ["second"];
    final.config.inputRefs = [{ kind: "step", stepId: "second" }];
    confirmed.steps = [first!, review!, second!, final];
    const original = structuredClone(confirmed);
    expect(workflowDispatchDefinition(confirmed).snapshot).toMatchObject({
      steps: [
        { id: "first", brief: "Review\n{review}" },
        { id: "second", dependsOn: ["step_3", "first"], brief: "Review\n{step_3}\n{first}" },
      ],
      reviews: [
        { id: "step_3", stepId: "first", dependsOn: ["first"] },
        { id: "review_", stepId: "second", dependsOn: ["second"] },
      ],
    });
    expect(confirmed).toEqual(original);
  });

  it("keeps current mandatory-review coverage checks across intermediate and final reviews", () => {
    const confirmed = reviewedVersion();
    const intermediate = structuredClone(confirmed.steps[3]!);
    intermediate.id = "intermediate";
    intermediate.dependsOn = ["first"];
    intermediate.config.inputRefs = [{ kind: "step", stepId: "first" }];
    confirmed.steps[1]!.dependsOn = ["intermediate"];
    confirmed.steps.splice(1, 0, intermediate);
    const current = structuredClone(confirmed.teamGraph!);
    current.revision = 2;
    current.nodes[0]!.reviewRules = [{ reviewerNodeId: "reviewer", taskTypeKeywords: ["Review"] }];
    expect(workflowDispatchDefinition(confirmed, current).snapshot).toMatchObject({
      organizationRevision: 2,
      reviews: [
        { id: "intermediate", stepId: "first", dependsOn: ["first"] },
        { id: "review", stepId: "third", dependsOn: ["third"] },
      ],
    });
    confirmed.steps[4]!.dependsOn = ["first"];
    confirmed.steps[4]!.config.inputRefs = [{ kind: "step", stepId: "first" }];
    expect(() => workflowDispatchDefinition(confirmed, current)).toThrow(
      expect.objectContaining({ _tag: "WorkflowDispatchUnsupported", stepId: "first" }),
    );
  });

  it("requires a pinned person ID for every general review, not only the first", () => {
    const confirmed = reviewedVersion();
    const followup = structuredClone(confirmed.steps[3]!);
    followup.id = "followup";
    followup.ownerId = "other_reviewer";
    followup.dependsOn = ["review"];
    followup.config.inputRefs = [{ kind: "step", stepId: "review" }];
    confirmed.steps.push(followup);
    confirmed.teamGraph!.nodes.push({
      ...structuredClone(confirmed.teamGraph!.nodes[1]!),
      id: "other_reviewer",
      binding: { kind: "human", personName: "Unpinned" },
    });
    confirmed.memberIds!.push("other_reviewer");
    expect(() => workflowDispatchDefinition(confirmed)).toThrow(
      expect.objectContaining({ _tag: "WorkflowDispatchUnsupported", stepId: "followup" }),
    );
  });

  it("rejects a cycle through review nodes instead of emitting an unrunnable DAG", () => {
    const confirmed = reviewedVersion();
    const followup = structuredClone(confirmed.steps[3]!);
    followup.id = "followup";
    followup.dependsOn = ["review"];
    confirmed.steps[3]!.dependsOn = ["followup"];
    confirmed.steps.push(followup);
    expect(() => workflowDispatchDefinition(confirmed)).toThrow(WorkflowDispatchUnsupported);
  });

  it.each(["confirmed", "current"])(
    "refuses a capability owner in the %s organization",
    (target) => {
      const confirmed = version();
      const current = structuredClone(confirmed.teamGraph!);
      Object.assign((target === "confirmed" ? confirmed.teamGraph! : current).nodes[0]!, {
        type: "capability",
      });
      expect(() => workflowDispatchDefinition(confirmed, current)).toThrow(
        expect.objectContaining({ _tag: "WorkflowDispatchUnsupported", stepId: "first" }),
      );
    },
  );

  it("pins the current reviewer's stable identity and owner node for the review panel", () => {
    const confirmed = reviewedVersion();
    const current = structuredClone(confirmed.teamGraph!);
    current.revision = 4;
    current.nodes[1]!.binding = {
      kind: "human",
      personId: "person",
      personName: "Renamed reviewer",
    };
    expect(workflowDispatchDefinition(confirmed, current).snapshot.review).toEqual({
      title: "Final review",
      stepId: "third",
      reviewerId: "person",
      ownerNodeId: "reviewer",
    });
    expect(workflowDispatchDefinition(confirmed, current).snapshot).not.toHaveProperty("reviews");
  });

  it.each([undefined, "", "   "])(
    "refuses a review without a stable person ID (%s) rather than using a display name",
    (personId) => {
      const confirmed = reviewedVersion();
      confirmed.teamGraph!.nodes[1]!.binding = {
        kind: "human",
        ...(personId === undefined ? {} : { personId }),
        personName: "Reviewer",
      };
      expect(() => workflowDispatchDefinition(confirmed)).toThrow(
        expect.objectContaining({ _tag: "WorkflowDispatchUnsupported", stepId: "review" }),
      );
    },
  );

  it("does not manufacture hard limits for explicitly unconstrained organization and steps", () => {
    const confirmed = unconstrainedVersion();
    expect(workflowDispatchDefinition(confirmed).snapshot.hardLimits).toEqual([]);
  });

  it("pins a compatible current revision without rewriting the historical version", () => {
    const confirmed = version();
    const original = structuredClone(confirmed);
    const current = structuredClone(confirmed.teamGraph!);
    current.revision = 12;
    current.teamName = "Renamed team";
    current.nodes[0]!.name = "Renamed role";
    current.nodes[0]!.binding = { kind: "agent", instanceId: "codex", agentName: "Renamed agent" };
    current.nodes.push({ ...structuredClone(current.nodes[0]!), id: "unrelated" });

    expect(workflowDispatchDefinition(confirmed, current).snapshot).toMatchObject({
      workflowVersionId: "workflow/v1",
      teamId: "team",
      organizationRevision: 12,
      steps: [
        { agentInstanceId: "codex" },
        { agentInstanceId: "codex" },
        { agentInstanceId: "codex" },
      ],
    });
    expect(confirmed).toEqual(original);
    expect(workflowDispatchDefinition(confirmed).snapshot.organizationRevision).toBe(1);
  });

  it("retains finite token and tool restrictions for the executor's enforcement gate", () => {
    expect(workflowDispatchDefinition(version()).snapshot.hardLimits).toEqual([
      { kind: "token", value: "4000", stepId: "first" },
      { kind: "tool", value: "read", stepId: "first" },
      { kind: "token", value: "4000", stepId: "second" },
      { kind: "tool", value: "read", stepId: "second" },
      { kind: "token", value: "4000", stepId: "third" },
      { kind: "tool", value: "read", stepId: "third" },
    ]);
  });

  it("does not confuse the explicit no-tools restriction with unconstrained tools", () => {
    const confirmed = unconstrainedVersion();
    for (const step of confirmed.steps) step.config.tools = "无工具";
    expect(workflowDispatchDefinition(confirmed).snapshot.hardLimits).toEqual([
      { kind: "tool", value: "无工具", stepId: "first" },
      { kind: "tool", value: "无工具", stepId: "second" },
      { kind: "tool", value: "无工具", stepId: "third" },
    ]);
  });

  it.each([{ allowedTools: [] }, {}])(
    "preserves legacy no-tools policies $allowedTools even after the organization opts into defaults",
    (policy) => {
      const confirmed = unconstrainedVersion();
      Object.assign(confirmed.teamGraph!.nodes[0]!, { tools: "无工具", ...policy });
      if (!("allowedTools" in policy)) delete confirmed.teamGraph!.nodes[0]!.allowedTools;
      const before = structuredClone(confirmed);
      const current = structuredClone(confirmed.teamGraph!);
      Object.assign(current.nodes[0]!, { tools: "", allowedTools: null });
      expect(workflowDispatchDefinition(confirmed, current).snapshot.hardLimits).toEqual([
        { kind: "tool", value: "无工具", stepId: "first" },
        { kind: "tool", value: "无工具", stepId: "second" },
        { kind: "tool", value: "无工具", stepId: "third" },
      ]);
      expect(confirmed).toEqual(before);
    },
  );

  it.each([{ allowedTools: [] }, { allowedTools: [""] }])(
    "does not discard an explicit empty allowlist $allowedTools behind a blank display label",
    (policy) => {
      const confirmed = unconstrainedVersion();
      Object.assign(confirmed.teamGraph!.nodes[0]!, policy);
      expect(workflowDispatchDefinition(confirmed).snapshot.hardLimits).toEqual([
        { kind: "tool", value: "无工具", stepId: "first" },
        { kind: "tool", value: "无工具", stepId: "second" },
        { kind: "tool", value: "无工具", stepId: "third" },
      ]);
    },
  );

  it("does not infer unlimited tokens from a large legacy numeric limit alone", () => {
    const confirmed = unconstrainedVersion();
    delete confirmed.teamGraph!.nodes[0]!.tokenLimit;
    expect(workflowDispatchDefinition(confirmed).snapshot.hardLimits).toEqual([
      { kind: "token", value: String(Number.MAX_SAFE_INTEGER), stepId: "first" },
      { kind: "token", value: String(Number.MAX_SAFE_INTEGER), stepId: "second" },
      { kind: "token", value: String(Number.MAX_SAFE_INTEGER), stepId: "third" },
    ]);
  });

  it("inherits organizational tool restrictions when step tools are blank", () => {
    const confirmed = unconstrainedVersion();
    confirmed.teamGraph!.nodes[0]!.allowedTools = ["read"];
    confirmed.teamGraph!.nodes[0]!.tools = "read";
    expect(workflowDispatchDefinition(confirmed).snapshot.hardLimits).toEqual([
      { kind: "tool", value: "read", stepId: "first" },
      { kind: "tool", value: "read", stepId: "second" },
      { kind: "tool", value: "read", stepId: "third" },
    ]);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "fails closed on invalid stored token limits (%s)",
    (tokens) => {
      const confirmed = unconstrainedVersion();
      confirmed.steps[0]!.config.tokens = tokens;
      expect(() => workflowDispatchDefinition(confirmed)).toThrow(WorkflowDispatchUnsupported);
    },
  );

  it.each([null, undefined, "", "unlimited"])(
    "does not reinterpret an invalid stored token value (%s) as the supported unlimited sentinel",
    (tokens) => {
      const confirmed = unconstrainedVersion();
      Object.assign(confirmed.steps[0]!.config, { tokens });
      expect(() => workflowDispatchDefinition(confirmed)).toThrow(WorkflowDispatchUnsupported);
    },
  );

  it.each(["unlimited", "不限", "无约束"])(
    "does not silently discard a nonblank tool policy (%s)",
    (tools) => {
      const confirmed = unconstrainedVersion();
      confirmed.steps[0]!.config.tools = tools;
      expect(workflowDispatchDefinition(confirmed).snapshot.hardLimits).toEqual([
        { kind: "tool", value: tools, stepId: "first" },
      ]);
    },
  );

  it("allows a new policy limit that still covers the confirmed step configuration", () => {
    const confirmed = version();
    const current = structuredClone(confirmed.teamGraph!);
    current.revision = 2;
    Object.assign(current.nodes[0]!, {
      tokenLimit: 4000,
      allowedTools: ["read", "write"],
      allowedModels: ["model", "alternative"],
    });
    expect(workflowDispatchDefinition(confirmed, current).snapshot.organizationRevision).toBe(2);
  });

  it("does not add editor-only requirements to the dispatch definition", () => {
    const confirmed = unconstrainedVersion();
    confirmed.inputFields = [];
    confirmed.description = "";
    confirmed.deliverable = "";
    for (const step of confirmed.steps) {
      step.config.inputRefs = [];
      step.config.outputKey = "";
      step.config.outputLabel = "";
    }
    expect(workflowDispatchDefinition(confirmed)).toMatchObject({
      form: { fields: [] },
      snapshot: { hardLimits: [] },
    });
  });

  it.each(["tokens", "tools"] as const)(
    "rejects a newly constrained %s policy rather than silently changing an unlimited step",
    (policy) => {
      const confirmed = unconstrainedVersion();
      const current = structuredClone(confirmed.teamGraph!);
      if (policy === "tokens") current.nodes[0]!.tokenLimit = 4000;
      else current.nodes[0]!.allowedTools = ["read"];
      expect(() => workflowDispatchDefinition(confirmed, current)).toThrow(
        expect.objectContaining({ _tag: "WorkflowDispatchUnsupported", stepId: "first" }),
      );
    },
  );

  it("retains confirmed limits when the current organization relaxes its policies", () => {
    const confirmed = version();
    const current = structuredClone(confirmed.teamGraph!);
    Object.assign(current.nodes[0]!, { tokenLimit: null, allowedTools: null, allowedModels: [] });
    expect(workflowDispatchDefinition(confirmed, current).snapshot.hardLimits).toEqual(
      workflowDispatchDefinition(confirmed).snapshot.hardLimits,
    );
  });

  it("preserves no-tools steps even when the current tool allowance changes", () => {
    const confirmed = unconstrainedVersion();
    for (const step of confirmed.steps) step.config.tools = "无工具";
    const current = structuredClone(confirmed.teamGraph!);
    current.nodes[0]!.allowedTools = ["read"];
    expect(workflowDispatchDefinition(confirmed, current).snapshot.hardLimits).toEqual(
      confirmed.steps.map((step) => ({ kind: "tool", value: "无工具", stepId: step.id })),
    );
  });

  it("accepts narrowed tool and model allowances that still cover each step", () => {
    const confirmed = version();
    Object.assign(confirmed.teamGraph!.nodes[0]!, {
      allowedTools: ["read", "write"],
      allowedModels: ["model", "other"],
    });
    const current = structuredClone(confirmed.teamGraph!);
    Object.assign(current.nodes[0]!, { allowedTools: ["read"], allowedModels: ["model"] });
    expect(workflowDispatchDefinition(confirmed, current).snapshot.hardLimits).toEqual(
      workflowDispatchDefinition(confirmed).snapshot.hardLimits,
    );
  });

  it.each<{
    change: string;
    update: (graph: TeamGraphSnapshot) => void;
  }>([
    {
      change: "deleted owner",
      update: (graph) => {
        graph.nodes = [];
      },
    },
    {
      change: "cleared binding",
      update: (graph) => {
        graph.nodes[0]!.binding = null;
      },
    },
    {
      change: "replaced agent",
      update: (graph) => {
        graph.nodes[0]!.binding = { kind: "agent", instanceId: "other", agentName: "Other" };
      },
    },
    {
      change: "changed binding kind",
      update: (graph) => {
        graph.nodes[0]!.binding = { kind: "human", personId: "person", personName: "Person" };
      },
    },
    {
      change: "conflicting token cap",
      update: (graph) => {
        graph.nodes[0]!.tokenLimit = 1000;
      },
    },
    {
      change: "conflicting tools",
      update: (graph) => {
        graph.nodes[0]!.allowedTools = ["write"];
      },
    },
    {
      change: "conflicting model",
      update: (graph) => {
        graph.nodes[0]!.allowedModels = ["other"];
      },
    },
  ])("rejects $change and identifies the affected step", ({ update }) => {
    const confirmed = version();
    const current = structuredClone(confirmed.teamGraph!);
    current.revision = 2;
    update(current);
    expect(() => workflowDispatchDefinition(confirmed, current)).toThrow(
      expect.objectContaining({ _tag: "WorkflowDispatchUnsupported", stepId: "first" }),
    );
  });

  it("rejects switching the historical workflow to another team", () => {
    const confirmed = version();
    const current = { ...structuredClone(confirmed.teamGraph!), teamId: "other" };
    expect(() => workflowDispatchDefinition(confirmed, current)).toThrow(
      WorkflowDispatchUnsupported,
    );
  });

  it("rejects moving a role even if its ID and executable binding survive", () => {
    const confirmed = reviewedVersion();
    confirmed.teamGraph!.nodes[0]!.parents = ["reviewer"];
    const current = structuredClone(confirmed.teamGraph!);
    current.revision = 2;
    current.nodes[0]!.parents = [];
    expect(() => workflowDispatchDefinition(confirmed, current)).toThrow(
      expect.objectContaining({ stepId: "first" }),
    );
  });

  it("rejects a changed ancestor path even when the owner stays under the same parent", () => {
    const confirmed = reviewedVersion();
    const root = { ...structuredClone(confirmed.teamGraph!.nodes[1]!), id: "root" };
    confirmed.teamGraph!.nodes.push(root);
    confirmed.teamGraph!.nodes[0]!.parents = ["reviewer"];
    confirmed.teamGraph!.nodes[1]!.parents = ["root"];
    const current = structuredClone(confirmed.teamGraph!);
    current.nodes[1]!.parents = [];
    expect(() => workflowDispatchDefinition(confirmed, current)).toThrow(
      WorkflowDispatchUnsupported,
    );
  });

  it("retains the human review and accepts a newly applicable rule already covered by it", () => {
    const confirmed = reviewedVersion();
    const current = structuredClone(confirmed.teamGraph!);
    current.revision = 2;
    current.nodes[0]!.reviewRules = [{ reviewerNodeId: "reviewer", taskTypeKeywords: ["Review"] }];
    expect(workflowDispatchDefinition(confirmed, current).snapshot).toMatchObject({
      organizationRevision: 2,
      review: { title: "Final review", stepId: "third" },
    });
  });

  it("rejects a newly mandatory review the historical workflow does not cover", () => {
    const confirmed = version();
    const current = structuredClone(confirmed.teamGraph!);
    current.nodes[0]!.reviewRules = [{ reviewerNodeId: "reviewer", taskTypeKeywords: ["Review"] }];
    expect(() => workflowDispatchDefinition(confirmed, current)).toThrow(
      expect.objectContaining({ stepId: "first" }),
    );
  });

  it("ignores review policies for other task types", () => {
    const confirmed = version();
    const current = structuredClone(confirmed.teamGraph!);
    current.nodes[0]!.reviewRules = [
      { reviewerNodeId: "reviewer", taskTypeKeywords: ["unrelated"] },
    ];
    expect(() => workflowDispatchDefinition(confirmed, current)).not.toThrow();
  });

  it("does not let a review of only one parallel branch satisfy a mandatory rule for both", () => {
    const confirmed = reviewedVersion();
    confirmed.steps[2]!.dependsOn = [];
    confirmed.steps[2]!.config.inputRefs = [];
    const current = structuredClone(confirmed.teamGraph!);
    current.nodes[0]!.reviewRules = [{ reviewerNodeId: "reviewer", taskTypeKeywords: ["Review"] }];
    expect(() => workflowDispatchDefinition(confirmed, current)).toThrow(
      WorkflowDispatchUnsupported,
    );
  });

  it("rejects replacing the designated human reviewer but permits display-name changes", () => {
    const confirmed = reviewedVersion();
    const current = structuredClone(confirmed.teamGraph!);
    current.nodes[1]!.binding = { kind: "human", personId: "person", personName: "Renamed" };
    expect(() => workflowDispatchDefinition(confirmed, current)).not.toThrow();
    current.nodes[1]!.binding = { kind: "human", personId: "other", personName: "Renamed" };
    expect(() => workflowDispatchDefinition(confirmed, current)).toThrow(
      expect.objectContaining({ stepId: "review" }),
    );
  });

  it.each(["dependency", "step input", "dispatch input"])(
    "rejects a missing %s instead of emitting an undefined wire reference",
    (reference) => {
      const confirmed = version();
      if (reference === "dependency") confirmed.steps[1]!.dependsOn = ["missing"];
      if (reference === "step input")
        confirmed.steps[1]!.config.inputRefs = [{ kind: "step", stepId: "missing" }];
      if (reference === "dispatch input")
        confirmed.steps[1]!.config.inputRefs = [{ kind: "dispatch", fieldKey: "missing" }];
      expect(() => workflowDispatchDefinition(confirmed)).toThrow(WorkflowDispatchUnsupported);
    },
  );

  it("rejects a step input that is not an upstream dependency", () => {
    const confirmed = version();
    confirmed.steps[0]!.config.inputRefs = [{ kind: "step", stepId: "third" }];
    expect(() => workflowDispatchDefinition(confirmed)).toThrow(WorkflowDispatchUnsupported);
  });

  it("rejects a cycle without traversing its input references indefinitely", () => {
    const confirmed = version();
    confirmed.steps[0]!.dependsOn = ["third"];
    expect(() => workflowDispatchDefinition(confirmed)).toThrow(WorkflowDispatchUnsupported);
  });

  it.each([
    "empty step",
    "duplicate step",
    "empty node",
    "duplicate node",
    "missing owner",
    "missing parent",
  ])("fails closed on a malformed stored graph: %s", (malformation) => {
    const confirmed = version();
    if (malformation === "empty step") confirmed.steps[0]!.id = "";
    if (malformation === "duplicate step") confirmed.steps[1]!.id = "first";
    if (malformation === "empty node") confirmed.teamGraph!.nodes[0]!.id = "";
    if (malformation === "duplicate node")
      confirmed.teamGraph!.nodes.push(structuredClone(confirmed.teamGraph!.nodes[0]!));
    if (malformation === "missing owner") confirmed.steps[0]!.ownerId = "missing";
    if (malformation === "missing parent") confirmed.teamGraph!.nodes[0]!.parents = ["missing"];
    expect(() => workflowDispatchDefinition(confirmed)).toThrow(WorkflowDispatchUnsupported);
  });

  it("rejects duplicate dispatch field keys before materials can be ambiguously resolved", () => {
    const confirmed = version();
    confirmed.inputFields.push(structuredClone(confirmed.inputFields[0]!));
    expect(() => workflowDispatchForm(confirmed)).toThrow(WorkflowDispatchUnsupported);
  });

  it("rejects a review whose target was deleted or whose own inputs no longer resolve", () => {
    const confirmed = reviewedVersion();
    confirmed.steps[3]!.dependsOn = ["missing"];
    expect(() => workflowDispatchDefinition(confirmed)).toThrow(WorkflowDispatchUnsupported);
    confirmed.steps[3]!.dependsOn = ["third"];
    confirmed.steps[3]!.config.inputRefs = [{ kind: "step", stepId: "missing" }];
    expect(() => workflowDispatchDefinition(confirmed)).toThrow(WorkflowDispatchUnsupported);
  });

  it("rejects execution inputs that reference a downstream human review", () => {
    const confirmed = reviewedVersion();
    confirmed.steps[1]!.config.inputRefs = [{ kind: "step", stepId: "review" }];
    expect(() => workflowDispatchDefinition(confirmed)).toThrow(WorkflowDispatchUnsupported);
  });

  it("keeps generated step IDs disjoint from dispatch field IDs", () => {
    const confirmed = version();
    confirmed.inputFields[0]!.key = "first";
    for (const step of confirmed.steps) {
      for (const ref of step.config.inputRefs) {
        if (ref.kind === "dispatch") ref.fieldKey = "first";
      }
    }
    const snapshot = workflowDispatchDefinition(confirmed).snapshot;
    expect(snapshot.steps[0]!.id).toBe("first_");
    expect(snapshot.steps[2]!.brief).toBe("Review\n{first_}");
    expect(snapshot.steps[0]!.brief).toBe("Review\n{first}");
  });

  it.each(["step", "organization node"])("rejects a stored %s whose ID is absent", (target) => {
    const confirmed = version();
    if (target === "step") Object.assign(confirmed.steps[0]!, { id: undefined });
    else Object.assign(confirmed.teamGraph!.nodes[0]!, { id: undefined });
    expect(() => workflowDispatchDefinition(confirmed)).toThrow(WorkflowDispatchUnsupported);
  });

  it("does not treat matching revision numbers as proof of compatibility", () => {
    const confirmed = version();
    const current = structuredClone(confirmed.teamGraph!);
    current.nodes[0]!.binding = { kind: "agent", instanceId: "other", agentName: "Other" };
    expect(() => workflowDispatchDefinition(confirmed, current)).toThrow(
      WorkflowDispatchUnsupported,
    );
  });

  it("allows reordering the same parent set without changing organization paths", () => {
    const confirmed = reviewedVersion();
    const secondParent = { ...structuredClone(confirmed.teamGraph!.nodes[1]!), id: "secondParent" };
    confirmed.teamGraph!.nodes.push(secondParent);
    confirmed.teamGraph!.nodes[0]!.parents = ["reviewer", "secondParent"];
    const current = structuredClone(confirmed.teamGraph!);
    current.nodes[0]!.parents.reverse();
    expect(() => workflowDispatchDefinition(confirmed, current)).not.toThrow();
  });

  it("rejects an organization cycle reachable from a workflow owner", () => {
    const confirmed = reviewedVersion();
    confirmed.teamGraph!.nodes[0]!.parents = ["reviewer"];
    confirmed.teamGraph!.nodes[1]!.parents = ["agent"];
    expect(() => workflowDispatchDefinition(confirmed)).toThrow(WorkflowDispatchUnsupported);
  });

  it("rejects an empty workflow", () => {
    const confirmed = version();
    confirmed.steps = [];
    expect(() => workflowDispatchDefinition(confirmed)).toThrow(WorkflowDispatchUnsupported);
  });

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

  it("dispatches a version using the editor's generated field identifier", () => {
    const confirmed = version();
    confirmed.inputFields[0]!.key = "field-1";
    for (const step of confirmed.steps) {
      step.config.inputRefs = step.config.inputRefs.map((ref) =>
        ref.kind === "dispatch" ? { ...ref, fieldKey: "field-1" } : ref,
      );
    }
    const definition = workflowDispatchDefinition(confirmed);
    expect(definition.form.fields[0]?.id).toBe("field-1");
    expect(definition.snapshot.steps[0]?.brief).toContain("{field-1}");
  });

  it("refuses unrepresentable forms and incorrectly bound review owners", () => {
    const confirmed = version();
    confirmed.inputFields[0]!.key = "not a field id";
    expect(() => workflowDispatchDefinition(confirmed)).toThrow();
    const unsupported = version();
    unsupported.steps[1]!.mode = "humanReview";
    expect(() => workflowDispatchDefinition(unsupported)).toThrow(WorkflowDispatchUnsupported);
    expect(workflowDispatchForm(unsupported).fields).toEqual([
      { id: "position", label: "Position", kind: "shortText", required: true, help: "Role" },
    ]);
  });
});
