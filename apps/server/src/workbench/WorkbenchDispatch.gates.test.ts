import { describe, expect, it } from "@effect/vitest";
import { checkDispatch } from "./WorkbenchDispatch.ts";
import { ExecutionSnapshot } from "./WorkbenchSchema.ts";

const snapshot = () =>
  new ExecutionSnapshot({
    workflowVersionId: "version",
    projectId: "project",
    teamId: "team",
    steps: [
      { id: "draft", name: "Draft", agentInstanceId: "agent", model: "model", brief: "Draft" },
      {
        id: "publish",
        name: "Publish",
        agentInstanceId: "agent",
        model: "model",
        brief: "Publish",
        dependsOn: ["editorial"],
      },
    ],
    reviews: [
      {
        id: "editorial",
        title: "Editorial",
        stepId: "draft",
        reviewerId: "reviewer",
        dependsOn: ["draft"],
      },
    ],
  });
const gate = (value: ExecutionSnapshot) =>
  checkDispatch({
    snapshot: value,
    form: [],
    input: {},
    capabilities: { enforces: () => false, instanceAvailable: () => true },
  });

describe("manual DAG dispatch structural gate", () => {
  it("accepts a review-only workflow with a real intake review", () => {
    const value = snapshot();
    expect(
      gate(
        new ExecutionSnapshot({
          ...value,
          steps: [],
          reviews: [{ ...value.reviews![0]!, stepId: "editorial", dependsOn: [] }],
        }),
      ),
    ).toBeUndefined();
  });
  it("accepts execution after a persisted review node", () => {
    expect(gate(snapshot())).toBeUndefined();
  });
  it("refuses cycles through review nodes", () => {
    const value = snapshot();
    expect(
      gate(
        new ExecutionSnapshot({
          ...value,
          reviews: [{ ...value.reviews![0]!, dependsOn: ["publish"] }],
        }),
      )?.message,
    ).toContain("itself");
  });
  it("refuses unknown review dependencies", () => {
    const value = snapshot();
    expect(
      gate(
        new ExecutionSnapshot({
          ...value,
          reviews: [{ ...value.reviews![0]!, dependsOn: ["missing"] }],
        }),
      )?.message,
    ).toContain("missing");
  });
  it("refuses duplicate review and execution identities", () => {
    const value = snapshot();
    expect(
      gate(new ExecutionSnapshot({ ...value, reviews: [{ ...value.reviews![0]!, id: "draft" }] }))
        ?.message,
    ).toContain("draft");
  });
});
