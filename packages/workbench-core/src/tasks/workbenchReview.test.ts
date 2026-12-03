import { describe, expect, it } from "vite-plus/test";

import {
  attemptCreated,
  buildReviewTask,
  consumptionBasis,
  consumingStepIds,
  downstreamStepIds,
  isReviewReady,
  returnImpact,
} from "./workbenchReview.ts";

const resumeReviewGraph = buildReviewTask({
  taskId: "task-025",
  steps: [
    { stepId: "criteria", dependsOn: [], executor: "OD / Claude Code" },
    { stepId: "firstScreen", dependsOn: ["criteria"], executor: "招聘 / Codex" },
    { stepId: "summarize", dependsOn: ["criteria"], executor: "招聘 / Codex" },
    {
      stepId: "secondReview",
      dependsOn: ["firstScreen", "summarize"],
      executor: "HR 总管",
      reviewerId: "user-hr",
    },
  ],
});

describe("review join readiness", () => {
  it("waits for every direct upstream step to succeed before opening review", () => {
    const succeeded = new Set(["criteria", "firstScreen"]);
    expect(isReviewReady(resumeReviewGraph, "secondReview", succeeded)).toBe(false);
  });

  it("opens the review once all direct upstream branches have succeeded", () => {
    const succeeded = new Set(["criteria", "firstScreen", "summarize"]);
    expect(isReviewReady(resumeReviewGraph, "secondReview", succeeded)).toBe(true);
  });

  it("does not count an upstream step twice through overlapping branches", () => {
    // firstScreen and summarize both depend on criteria; criteria alone is not enough.
    const succeeded = new Set(["criteria"]);
    expect(isReviewReady(resumeReviewGraph, "secondReview", succeeded)).toBe(false);
  });
});

describe("return impact", () => {
  it("collects only the steps that transitively depend on the returned output", () => {
    expect(downstreamStepIds(resumeReviewGraph.steps, "firstScreen")).toEqual(["secondReview"]);
    expect(downstreamStepIds(resumeReviewGraph.steps, "criteria").sort()).toEqual([
      "firstScreen",
      "secondReview",
      "summarize",
    ]);
  });

  it("takes in the returned step and everything downstream of it, sparing siblings", () => {
    const affected = returnImpact(
      { steps: resumeReviewGraph.steps, attempts: { firstScreen: 1, secondReview: 1 } },
      "firstScreen",
    );
    // firstScreen itself reruns; criteria and summarize keep their results.
    expect(affected.has("firstScreen")).toBe(true);
    expect(affected.has("secondReview")).toBe(true);
    expect(affected.has("criteria")).toBe(false);
    expect(affected.has("summarize")).toBe(false);
  });

  it("includes the returned step in the affected set", () => {
    const affected = returnImpact({ steps: resumeReviewGraph.steps, attempts: {} }, "criteria");
    expect([...affected].sort()).toEqual(["criteria", "firstScreen", "secondReview", "summarize"]);
  });
});

describe("attempts", () => {
  it("starts the returned step's next attempt at a fresh number", () => {
    expect(attemptCreated({ attempt: 2 })).toEqual({ attempt: 3 });
  });
});

describe("attempt-exact consumption", () => {
  const steps = buildReviewTask({
    taskId: "task-attempts",
    steps: [
      { stepId: "producer", dependsOn: [], executor: "OD" },
      { stepId: "consumer", dependsOn: ["producer"], executor: "Recruiting" },
      { stepId: "sibling", dependsOn: ["producer"], executor: "Recruiting" },
    ],
  }).steps;

  const attempts = { producer: 2, consumer: 2, sibling: 2 };

  it("follows a record that names the output attempt being returned", () => {
    expect(
      consumingStepIds(
        {
          steps,
          attempts,
          consumedOutputs: {
            consumer: { attempt: 2, consumed: [{ stepId: "producer", attempt: 2 }] },
            sibling: { attempt: 2, consumed: [] },
          },
        },
        "producer",
      ),
    ).toEqual(["consumer"]);
  });

  it("drops an output whose attempt is not the one being returned", () => {
    // consumer read producer attempt 1; producer now returns attempt 2, which it never read,
    // so consumer is preserved while the unreported sibling falls back to its structural edge.
    const stale = {
      consumer: { attempt: 2, consumed: [{ stepId: "producer", attempt: 1 }] },
    };
    expect(consumptionBasis({ steps, attempts, consumedOutputs: stale }, "consumer")).toBe(
      "recorded",
    );
    expect(consumingStepIds({ steps, attempts, consumedOutputs: stale }, "producer")).toEqual([
      "sibling",
    ]);
  });

  it("ignores a record left over from a superseded consumer attempt", () => {
    // consumer is at attempt 3 but its only record is for attempt 2: unknown, so structural.
    expect(
      consumptionBasis(
        {
          steps,
          attempts: { ...attempts, consumer: 3 },
          consumedOutputs: { consumer: { attempt: 2, consumed: [] } },
        },
        "consumer",
      ),
    ).toBe("stale");
  });

  it("trusts a live record that lists no outputs", () => {
    // Reported "read nothing" at the live attempt: the step is preserved, no structural guess.
    expect(
      consumingStepIds(
        {
          steps,
          attempts,
          consumedOutputs: {
            consumer: { attempt: 2, consumed: [{ stepId: "producer", attempt: 2 }] },
            sibling: { attempt: 2, consumed: [] },
          },
        },
        "producer",
      ),
    ).toEqual(["consumer"]);
  });

  it("leaves a never-dispatched step on its first attempt but keeps a dispatched one", () => {
    const chain = buildReviewTask({
      taskId: "task-undispatched",
      steps: [
        { stepId: "producer", dependsOn: [], executor: "OD" },
        { stepId: "consumer", dependsOn: ["producer"], executor: "Recruiting" },
        { stepId: "waiting", dependsOn: ["producer"], executor: "Recruiting" },
        { stepId: "gate", dependsOn: ["producer"], executor: "HR", reviewerId: "user-hr" },
      ],
    }).steps;
    const input = {
      steps: chain,
      attempts: { producer: 1, consumer: 1, waiting: 1, gate: 1 },
      statuses: {
        producer: "succeeded" as const,
        consumer: "pending" as const,
        waiting: "pending" as const,
        gate: "waitingReview" as const,
      },
      consumedOutputs: {
        consumer: { attempt: 1, consumed: [{ stepId: "producer", attempt: 1 }] },
      },
      consumptionRecording: true,
    };
    // `waiting` never ran and must keep its first attempt; `gate` is dispatched, so it reruns.
    expect(consumingStepIds(input, "producer").sort()).toEqual(["consumer", "gate"]);
    // Without the recording-from-creation fact the task is legacy: absence falls back.
    expect(consumingStepIds({ ...input, consumptionRecording: false }, "producer").sort()).toEqual([
      "consumer",
      "gate",
      "waiting",
    ]);
  });

  it("keeps the structural fallback for a legacy absence even when another step recorded", () => {
    const chain = buildReviewTask({
      taskId: "task-mixed",
      steps: [
        { stepId: "producer", dependsOn: [], executor: "OD" },
        { stepId: "recorded", dependsOn: ["producer"], executor: "Recruiting" },
        { stepId: "legacyRunning", dependsOn: ["producer"], executor: "Recruiting" },
      ],
    }).steps;
    const mixed = {
      steps: chain,
      attempts: { producer: 1, recorded: 1, legacyRunning: 1 },
      statuses: {
        producer: "succeeded" as const,
        recorded: "pending" as const,
        legacyRunning: "pending" as const,
      },
      consumedOutputs: {
        recorded: { attempt: 1, consumed: [{ stepId: "producer", attempt: 1 }] },
      },
      // A graph that did not record every dispatch: `legacyRunning` may be running with no record.
      consumptionRecording: false,
    };
    expect(consumingStepIds(mixed, "producer").sort()).toEqual(["legacyRunning", "recorded"]);
    // A graph that recorded from creation reads the same absence as "never dispatched".
    expect(consumingStepIds({ ...mixed, consumptionRecording: true }, "producer").sort()).toEqual([
      "recorded",
    ]);
  });

  it("does not treat a stale record's output as read", () => {
    // A live record on consumer but naming producer attempt 1 while producer returns
    // attempt 2: the exact-attempt filter drops it, so sibling's structural edge decides.
    expect(
      consumingStepIds(
        {
          steps,
          attempts,
          consumedOutputs: {
            consumer: { attempt: 2, consumed: [{ stepId: "producer", attempt: 1 }] },
          },
        },
        "producer",
      ),
    ).toContain("sibling");
  });
});
