import { beforeEach, describe, expect, it } from "vite-plus/test";

import { createWorkbenchReviewService, WorkbenchReviewError } from "./workbenchReviewService.ts";
import { createWorkbenchReviewMemoryStore } from "./workbenchReviewMemoryStore.ts";

/** 04-01 task #025 shape: parallel branches joined by a manual review step. */
function createService() {
  const store = createWorkbenchReviewMemoryStore();
  const service = createWorkbenchReviewService({ store });
  service.createTask({
    consumptionRecording: true,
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
  return { store, service };
}

function runToReview(service: ReturnType<typeof createService>["service"]) {
  service.completeStep({ taskId: "task-025", stepId: "criteria" });
  service.completeStep({ taskId: "task-025", stepId: "firstScreen" });
  service.completeStep({ taskId: "task-025", stepId: "summarize" });
}

function rerunToReview(service: ReturnType<typeof createService>["service"]) {
  service.completeStep({ taskId: "task-025", stepId: "criteria" });
  service.completeStep({ taskId: "task-025", stepId: "firstScreen" });
  service.completeStep({ taskId: "task-025", stepId: "summarize" });
}

function errorOf(action: () => unknown): WorkbenchReviewError {
  try {
    action();
  } catch (error) {
    return error as WorkbenchReviewError;
  }
  throw new Error("Expected the action to fail");
}

describe("decision authorization", () => {
  it("refuses and rolls back a decision that is no longer authorized", () => {
    const store = createWorkbenchReviewMemoryStore();
    const service = createWorkbenchReviewService({
      store,
      authorizeDecision: () => {
        throw new WorkbenchReviewError("review_paused", "The old round is paused.");
      },
    });
    service.createTask({
      taskId: "task-a",
      steps: [{ stepId: "review", dependsOn: [], executor: "HR", reviewerId: "user-hr" }],
    });
    const error = errorOf(() =>
      service.decideReview(
        { taskId: "task-a", stepId: "review", attempt: 1, decision: "approve" },
        { actorId: "user-hr" },
      ),
    );
    expect(error.code).toBe("review_paused");
    // The throw happens before the write, so no signature lands.
    expect(store.getTask("task-a")?.reviews).toMatchObject([{ stepId: "review", status: "open" }]);
  });
});

describe("pending queue ownership", () => {
  it("opens an entry review immediately and unlocks dependent reviews after approval", () => {
    const store = createWorkbenchReviewMemoryStore();
    const events: string[] = [];
    const service = createWorkbenchReviewService({
      store,
      onEvent: (event) => events.push(event.type),
    });
    service.createTask({
      consumptionRecording: true,
      taskId: "entry-review",
      steps: [
        { stepId: "intake", dependsOn: [], executor: "Intake", reviewerId: "reviewer" },
        { stepId: "approval", dependsOn: ["intake"], executor: "Approval", reviewerId: "reviewer" },
      ],
    });
    expect(service.listOpenReviews().map((review) => review.stepId)).toEqual(["intake"]);
    expect(events).toEqual(["review.opened"]);
    service.decideReview(
      { taskId: "entry-review", stepId: "intake", attempt: 1, decision: "approve" },
      { actorId: "reviewer" },
    );
    expect(service.listOpenReviews().map((review) => review.stepId)).toEqual(["approval"]);
  });
  let service: ReturnType<typeof createService>["service"];
  beforeEach(() => {
    ({ service } = createService());
    runToReview(service);
  });

  it("counts the pending review for the assigned reviewer only (D04)", () => {
    expect(service.listOpenReviews({ reviewerId: "user-hr" }).map((r) => r.stepId)).toEqual([
      "secondReview",
    ]);
    expect(service.listOpenReviews({ reviewerId: "user-other" })).toEqual([]);
  });

  it("shows assigned reviewer and output attempt separately in the queue", () => {
    const [entry] = service.listOpenReviews({ reviewerId: "user-hr" });
    expect(entry).toMatchObject({
      taskId: "task-025",
      stepId: "secondReview",
      attempt: 1,
      assignedReviewerId: "user-hr",
    });
  });
});

describe("review decision", () => {
  let service: ReturnType<typeof createService>["service"];
  beforeEach(() => {
    ({ service } = createService());
    runToReview(service);
  });

  it("records the assigned reviewer and the real acting admin separately (D03)", () => {
    service.decideReview(
      { taskId: "task-025", stepId: "secondReview", attempt: 1, decision: "approve" },
      { actorId: "user-deputy" },
    );
    const record = service
      .getReviewHistory({ taskId: "task-025", stepId: "secondReview" })
      .find((r) => r.attempt === 1);
    expect(record).toMatchObject({
      assignedReviewerId: "user-hr",
      decidedByActorId: "user-deputy",
      status: "approved",
    });
    // Ownership stays with the assigned reviewer; the deputy is only audited.
    expect(service.listOpenReviews({ reviewerId: "user-deputy" })).toEqual([]);
  });

  it("rejects a second decision on the same review without producing a new result", () => {
    service.decideReview(
      { taskId: "task-025", stepId: "secondReview", attempt: 1, decision: "approve" },
      { actorId: "user-hr" },
    );
    const error = errorOf(() =>
      service.decideReview(
        {
          taskId: "task-025",
          stepId: "secondReview",
          attempt: 1,
          decision: "return",
          reason: "late",
          returnToStepId: "firstScreen",
        },
        { actorId: "user-hr" },
      ),
    );
    expect(error.code).toBe("review_not_open");
  });

  it("rejects a decision carrying an outdated attempt as stale", () => {
    service.decideReview(
      {
        taskId: "task-025",
        stepId: "secondReview",
        attempt: 1,
        decision: "return",
        reason: "漏了必答项",
        returnToStepId: "firstScreen",
      },
      { actorId: "user-hr" },
    );
    // Attempt 1 is finished; a decision submitted against it is stale.
    const error = errorOf(() =>
      service.decideReview(
        { taskId: "task-025", stepId: "secondReview", attempt: 1, decision: "approve" },
        { actorId: "user-hr" },
      ),
    );
    expect(error.code).toBe("review_not_open");
  });

  it("fails with a meaningful error for an unknown task or step", () => {
    expect(
      errorOf(() =>
        service.decideReview(
          { taskId: "task-404", stepId: "secondReview", attempt: 1, decision: "approve" },
          { actorId: "user-hr" },
        ),
      ).code,
    ).toBe("unknown_task");
    expect(
      errorOf(() =>
        service.decideReview(
          { taskId: "task-025", stepId: "nope", attempt: 1, decision: "approve" },
          { actorId: "user-hr" },
        ),
      ).code,
    ).toBe("unknown_step");
  });
});

describe("return for rework", () => {
  let service: ReturnType<typeof createService>["service"];
  beforeEach(() => {
    ({ service } = createService());
    runToReview(service);
  });

  it("requires a nonblank reason", () => {
    for (const reason of ["", "   "]) {
      const error = errorOf(() =>
        service.decideReview(
          {
            taskId: "task-025",
            stepId: "secondReview",
            attempt: 1,
            decision: "return",
            reason,
            returnToStepId: "firstScreen",
          },
          { actorId: "user-hr" },
        ),
      );
      expect(error.code).toBe("blank_reason");
    }
  });

  it("requires a valid rework target within the task", () => {
    expect(
      errorOf(() =>
        service.decideReview(
          {
            taskId: "task-025",
            stepId: "secondReview",
            attempt: 1,
            decision: "return",
            reason: "标准理解错了",
            returnToStepId: "criteria-missing",
          },
          { actorId: "user-hr" },
        ),
      ).code,
    ).toBe("invalid_return_target");
  });

  it("starts an independent attempt and keeps history on return", () => {
    service.decideReview(
      {
        taskId: "task-025",
        stepId: "secondReview",
        attempt: 1,
        decision: "return",
        reason: "漏了必答项",
        returnToStepId: "firstScreen",
      },
      { actorId: "user-hr" },
    );
    const task = service.getTask("task-025");
    expect(task?.stepRuns.firstScreen).toMatchObject({ attempt: 2, status: "pending" });
    // Historical opinions survive the return (R10).
    expect(service.getReviewHistory({ taskId: "task-025", stepId: "secondReview" })).toHaveLength(
      1,
    );
    // The returned review must be redone for the new attempt.
    expect(
      service.listOpenReviews({}).some((r) => r.stepId === "secondReview" && r.attempt === 1),
    ).toBe(false);
  });

  it("invalidates outputs that depend on the reworked step, preserving independent ones (A04)", () => {
    service.decideReview(
      {
        taskId: "task-025",
        stepId: "secondReview",
        attempt: 1,
        decision: "return",
        reason: "标准变了",
        returnToStepId: "criteria",
      },
      { actorId: "user-hr" },
    );
    const task = service.getTask("task-025");
    // criteria reruns; both branches consuming its output are invalidated too.
    expect(task?.stepRuns.criteria).toMatchObject({ attempt: 2, status: "pending" });
    expect(task?.stepRuns.firstScreen).toMatchObject({ attempt: 2, status: "pending" });
    expect(task?.stepRuns.summarize).toMatchObject({ attempt: 2, status: "pending" });
    // History is preserved.
    expect(
      service
        .getReviewHistory({ taskId: "task-025", stepId: "secondReview" })
        .map((r) => r.attempt),
    ).toEqual([1]);
  });
});

describe("join and unlock", () => {
  it("does not open the review until both parallel branches succeeded (R06)", () => {
    const { service } = createService();
    service.completeStep({ taskId: "task-025", stepId: "criteria" });
    service.completeStep({ taskId: "task-025", stepId: "firstScreen" });
    expect(service.listOpenReviews({ reviewerId: "user-hr" })).toEqual([]);
    const error = errorOf(() =>
      service.decideReview(
        { taskId: "task-025", stepId: "secondReview", attempt: 1, decision: "approve" },
        { actorId: "user-hr" },
      ),
    );
    expect(error.code).toBe("review_not_open");
  });

  it("marks the reviewed step approved after approval (D05)", () => {
    const { service } = createService();
    runToReview(service);
    service.decideReview(
      { taskId: "task-025", stepId: "secondReview", attempt: 1, decision: "approve" },
      { actorId: "user-hr" },
    );
    const task = service.getTask("task-025");
    expect(task?.stepRuns.secondReview).toMatchObject({ attempt: 1, status: "approved" });
  });

  it("requires a fresh approval for the new attempt after rework (D05)", () => {
    const { service } = createService();
    runToReview(service);
    service.decideReview(
      {
        taskId: "task-025",
        stepId: "secondReview",
        attempt: 1,
        decision: "return",
        reason: "补一次必审",
        returnToStepId: "firstScreen",
      },
      { actorId: "user-hr" },
    );
    rerunToReview(service);
    // Attempt 1's approval does not carry over: the review opens again on the new output,
    // and the step is back to waiting rather than approved.
    const open = service.listOpenReviews({ reviewerId: "user-hr" });
    expect(open.map((r) => r.attempt)).toEqual([2]);
    expect(service.getTask("task-025")?.stepRuns.secondReview).toMatchObject({
      attempt: 2,
      status: "waitingReview",
    });
  });
});

/**
 * E13 / S48–S49: a return propagates along the outputs the downstream steps actually
 * consumed, not along every structural dependency edge.
 */
describe("return impact follows real consumption", () => {
  function createConsumptionTask() {
    const store = createWorkbenchReviewMemoryStore();
    const service = createWorkbenchReviewService({ store });
    service.createTask({
      consumptionRecording: true,
      taskId: "task-e13",
      steps: [
        { stepId: "criteria", dependsOn: [], executor: "OD / Claude Code" },
        { stepId: "gate", dependsOn: ["criteria"], executor: "HR 总管", reviewerId: "user-hr" },
        // Reads criteria's output and is still running with no output of its own.
        { stepId: "consumerInFlight", dependsOn: ["criteria"], executor: "招聘 / Codex" },
        // Structurally depends on criteria but never read it.
        { stepId: "sibling", dependsOn: ["criteria"], executor: "招聘 / Codex" },
        { stepId: "independent", dependsOn: ["sibling"], executor: "招聘 / Codex" },
      ],
    });
    return { store, service };
  }

  function runToGate(service: ReturnType<typeof createConsumptionTask>["service"]) {
    service.completeStep({ taskId: "task-e13", stepId: "criteria" });
    service.completeStep({ taskId: "task-e13", stepId: "sibling" });
  }

  it("stops the in-flight consumer that read the returned output, even with no output yet", () => {
    const { service } = createConsumptionTask();
    runToGate(service);
    service.recordConsumption({
      taskId: "task-e13",
      stepId: "consumerInFlight",
      attempt: 1,
      consumed: [{ stepId: "criteria", attempt: 1 }],
    });
    expect(service.getTask("task-e13")?.stepRuns.consumerInFlight).toMatchObject({
      attempt: 1,
      status: "pending",
    });

    service.decideReview(
      {
        taskId: "task-e13",
        stepId: "gate",
        attempt: 1,
        decision: "return",
        reason: "标准理解错了",
        returnToStepId: "criteria",
      },
      { actorId: "user-hr" },
    );

    const task = service.getTask("task-e13");
    expect(task?.stepRuns.criteria).toMatchObject({ attempt: 2, status: "pending" });
    expect(task?.stepRuns.consumerInFlight).toMatchObject({ attempt: 2, status: "pending" });
  });

  it("preserves structural dependents that never consumed the returned output", () => {
    const { service } = createConsumptionTask();
    runToGate(service);
    service.recordConsumption({
      taskId: "task-e13",
      stepId: "consumerInFlight",
      attempt: 1,
      consumed: [{ stepId: "criteria", attempt: 1 }],
    });
    // sibling was dispatched and reports that it read no upstream output.
    service.recordConsumption({
      taskId: "task-e13",
      stepId: "sibling",
      attempt: 1,
      consumed: [],
    });

    service.decideReview(
      {
        taskId: "task-e13",
        stepId: "gate",
        attempt: 1,
        decision: "return",
        reason: "标准理解错了",
        returnToStepId: "criteria",
      },
      { actorId: "user-hr" },
    );

    const task = service.getTask("task-e13");
    // sibling only shares the structural edge; it keeps its result and its attempt.
    expect(task?.stepRuns.sibling).toMatchObject({ attempt: 1, status: "succeeded" });
    expect(task?.stepRuns.independent).toMatchObject({ attempt: 1, status: "pending" });
  });

  it("rework expires the old sign-off but leaves an unconsumed branch intact", () => {
    const { service } = createConsumptionTask();
    runToGate(service);
    service.recordConsumption({
      taskId: "task-e13",
      stepId: "consumerInFlight",
      attempt: 1,
      consumed: [{ stepId: "criteria", attempt: 1 }],
    });
    service.decideReview(
      { taskId: "task-e13", stepId: "gate", attempt: 1, decision: "approve" },
      { actorId: "user-hr" },
    );

    service.redo("task-e13", ["gate"]);

    const task = service.getTask("task-e13");
    expect(task?.stepRuns.gate).toMatchObject({ attempt: 2, status: "pending" });
    // The old sign-off stays as history on attempt 1 and no longer authorizes attempt 2.
    const history = service.getReviewHistory({ taskId: "task-e13", stepId: "gate" });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ attempt: 1, status: "approved" });
    expect(history[0]?.attempt).not.toBe(task?.stepRuns.gate?.attempt);
    // The branch that never consumed the returned output keeps its result and attempt.
    expect(task?.stepRuns.sibling).toMatchObject({ attempt: 1, status: "succeeded" });
  });

  it("falls back to the structural graph for a step with no record of its own", () => {
    const { service } = createConsumptionTask();
    runToGate(service);
    // A step dispatched before provenance recording existed has no record. Its structural
    // edge is all the evidence there is, so it must still be invalidated.
    service.recordConsumption({
      taskId: "task-e13",
      stepId: "consumerInFlight",
      attempt: 1,
      consumed: [{ stepId: "criteria", attempt: 1 }],
    });
    service.decideReview(
      {
        taskId: "task-e13",
        stepId: "gate",
        attempt: 1,
        decision: "return",
        reason: "标准理解错了",
        returnToStepId: "criteria",
      },
      { actorId: "user-hr" },
    );
    const task = service.getTask("task-e13");
    expect(task?.stepRuns.consumerInFlight).toMatchObject({ attempt: 2, status: "pending" });
    expect(task?.stepRuns.sibling).toMatchObject({ attempt: 2, status: "pending" });
  });

  it("falls back to the structural graph for a legacy task with no consumption record", () => {
    const store = createWorkbenchReviewMemoryStore();
    const steps = [
      { stepId: "criteria", dependsOn: [], executor: "OD / Claude Code" },
      { stepId: "gate", dependsOn: ["criteria"], executor: "HR 总管", reviewerId: "user-hr" },
      { stepId: "consumerInFlight", dependsOn: ["criteria"], executor: "招聘 / Codex" },
      { stepId: "sibling", dependsOn: ["criteria"], executor: "招聘 / Codex" },
    ];
    // A task pinned before consumption was recorded: no graph-level recording fact.
    store.createTask({
      task: { taskId: "task-e13", steps },
      stepRuns: Object.fromEntries(
        steps.map((step) => [step.stepId, { stepId: step.stepId, attempt: 1, status: "pending" }]),
      ),
      reviews: [],
      version: 0,
    });
    const service = createWorkbenchReviewService({ store });
    service.completeStep({ taskId: "task-e13", stepId: "criteria" });
    service.completeStep({ taskId: "task-e13", stepId: "sibling" });
    service.decideReview(
      {
        taskId: "task-e13",
        stepId: "gate",
        attempt: 1,
        decision: "return",
        reason: "标准理解错了",
        returnToStepId: "criteria",
      },
      { actorId: "user-hr" },
    );
    const task = service.getTask("task-e13");
    expect(task?.stepRuns.consumerInFlight).toMatchObject({ attempt: 2, status: "pending" });
    expect(task?.stepRuns.sibling).toMatchObject({ attempt: 2, status: "pending" });
  });
});

/**
 * Review findings F1/F2/F3/F4: the recorded provenance must name the exact producer AND
 * consumer attempt, historical attempts must stay readable, and a recorded-empty read must
 * stay distinguishable from absent legacy provenance.
 */
describe("consumption provenance is attempt-exact", () => {
  function createChain() {
    const store = createWorkbenchReviewMemoryStore();
    const service = createWorkbenchReviewService({ store });
    service.createTask({
      consumptionRecording: true,
      taskId: "task-chain",
      steps: [
        { stepId: "producer", dependsOn: [], executor: "OD" },
        { stepId: "gate", dependsOn: ["producer"], executor: "HR", reviewerId: "user-hr" },
        { stepId: "consumer", dependsOn: ["producer"], executor: "Recruiting" },
        { stepId: "unrelated", dependsOn: [], executor: "Recruiting" },
      ],
    });
    return { store, service };
  }

  it("applies a return when the record names the producer attempt now being returned", () => {
    const { service } = createChain();
    service.completeStep({ taskId: "task-chain", stepId: "producer" });
    service.recordConsumption({
      taskId: "task-chain",
      stepId: "consumer",
      attempt: 1,
      consumed: [{ stepId: "producer", attempt: 1 }],
    });
    service.decideReview(
      {
        taskId: "task-chain",
        stepId: "gate",
        attempt: 1,
        decision: "return",
        reason: "Producer output was wrong",
        returnToStepId: "producer",
      },
      { actorId: "user-hr" },
    );
    expect(service.getTask("task-chain")?.stepRuns.consumer).toMatchObject({
      attempt: 2,
      status: "pending",
    });
  });

  it("keeps the previous attempt's consumption readable after a rework bump", () => {
    const { store, service } = createChain();
    service.completeStep({ taskId: "task-chain", stepId: "producer" });
    service.recordConsumption({
      taskId: "task-chain",
      stepId: "consumer",
      attempt: 1,
      consumed: [{ stepId: "producer", attempt: 1 }],
    });
    service.decideReview(
      {
        taskId: "task-chain",
        stepId: "gate",
        attempt: 1,
        decision: "return",
        reason: "Producer output was wrong",
        returnToStepId: "producer",
      },
      { actorId: "user-hr" },
    );
    // After the rework the consumer is at attempt 2 with no report yet: the old attempt's
    // provenance is history and must still be readable, not overwritten.
    expect(store.getConsumptionHistory("task-chain", "consumer")).toContainEqual({
      attempt: 1,
      consumed: [{ stepId: "producer", attempt: 1 }],
    });
    expect(service.getTask("task-chain")?.consumedOutputs?.consumer?.attempt).toBe(1);
  });

  it("distinguishes a recorded read of nothing from absent legacy provenance", () => {
    const { service } = createChain();
    service.completeStep({ taskId: "task-chain", stepId: "producer" });
    // `consumer` ran before provenance existed: no record, but it was genuinely dispatched.
    service.completeStep({ taskId: "task-chain", stepId: "consumer" });
    service.recordConsumption({
      taskId: "task-chain",
      stepId: "unrelated",
      attempt: 1,
      consumed: [],
    });
    service.decideReview(
      {
        taskId: "task-chain",
        stepId: "gate",
        attempt: 1,
        decision: "return",
        reason: "Producer output was wrong",
        returnToStepId: "producer",
      },
      { actorId: "user-hr" },
    );
    const state = service.getTask("task-chain")!;
    // Reported: dispatched and read nothing, and structurally unrelated, so it is preserved.
    expect(state.stepRuns.unrelated).toMatchObject({ attempt: 1, status: "pending" });
    // Legacy absence on a step that did run: the structural edge decides and it reruns.
    expect(state.stepRuns.consumer).toMatchObject({ attempt: 2, status: "pending" });
  });

  it("drops a stale report without writing: no new attempt, no provenance, no version bump", () => {
    const { service } = createChain();
    service.completeStep({ taskId: "task-chain", stepId: "producer" });
    const before = service.getTask("task-chain")!;
    // consumer is at attempt 1; a report claiming attempt 2 must not attach to anything.
    service.recordConsumption({
      taskId: "task-chain",
      stepId: "consumer",
      attempt: 2,
      consumed: [{ stepId: "producer", attempt: 1 }],
    });
    const after = service.getTask("task-chain")!;
    expect(after.version).toBe(before.version);
    expect(after.consumedOutputs).toBeUndefined();
    expect(after.stepRuns.consumer).toMatchObject({ attempt: 1, status: "pending" });
  });
});

/**
 * E13's completed-and-signed consumer: returning an *upstream* output must expire the
 * approval a consumer had already earned, while an unrelated branch keeps its own.
 */
describe("upstream return invalidates a completed consumer's approval", () => {
  function createSignedChain() {
    const store = createWorkbenchReviewMemoryStore();
    const service = createWorkbenchReviewService({ store });
    service.createTask({
      consumptionRecording: true,
      taskId: "task-signed",
      steps: [
        { stepId: "producer", dependsOn: [], executor: "OD" },
        { stepId: "consumer", dependsOn: ["producer"], executor: "Recruiting" },
        {
          stepId: "consumerReview",
          dependsOn: ["consumer"],
          executor: "HR",
          reviewerId: "user-hr",
        },
        { stepId: "observer", dependsOn: ["producer"], executor: "Recruiting" },
        {
          stepId: "observerReview",
          dependsOn: ["observer"],
          executor: "HR",
          reviewerId: "user-hr",
        },
        { stepId: "unrelated", dependsOn: [], executor: "Recruiting" },
      ],
    });
    return { store, service };
  }

  it("expires the consumer's sign-off and keeps the unrelated branch", () => {
    const { service } = createSignedChain();
    service.completeStep({ taskId: "task-signed", stepId: "producer" });
    service.recordConsumption({
      taskId: "task-signed",
      stepId: "consumer",
      attempt: 1,
      consumed: [{ stepId: "producer", attempt: 1 }],
    });
    service.completeStep({ taskId: "task-signed", stepId: "consumer" });
    service.decideReview(
      { taskId: "task-signed", stepId: "consumerReview", attempt: 1, decision: "approve" },
      { actorId: "user-hr" },
    );
    service.completeStep({ taskId: "task-signed", stepId: "unrelated" });
    service.completeStep({ taskId: "task-signed", stepId: "observer" });

    // Return the upstream producer through the observer's gate.
    service.decideReview(
      {
        taskId: "task-signed",
        stepId: "observerReview",
        attempt: 1,
        decision: "return",
        reason: "The producer output was wrong",
        returnToStepId: "producer",
      },
      { actorId: "user-hr" },
    );

    const task = service.getTask("task-signed")!;
    // The completed consumer and its approved gate both rerun.
    expect(task.stepRuns.consumer).toMatchObject({ attempt: 2, status: "pending" });
    expect(task.stepRuns.consumerReview).toMatchObject({ attempt: 2, status: "pending" });
    // The old approval stays as history on attempt 1, not carried to the new attempt.
    expect(
      service
        .getReviewHistory({ taskId: "task-signed", stepId: "consumerReview" })
        .map((record) => [record.attempt, record.status]),
    ).toEqual([[1, "approved"]]);
    // An unrelated branch keeps its result and its attempt.
    expect(task.stepRuns.unrelated).toMatchObject({ attempt: 1, status: "succeeded" });
  });
});

describe("startRound", () => {
  it("keeps old sign-offs as history and requires a fresh review for the new round", () => {
    const store = createWorkbenchReviewMemoryStore();
    const service = createWorkbenchReviewService({ store });
    const steps = [
      { stepId: "work", dependsOn: [], executor: "worker" },
      { stepId: "check", dependsOn: ["work"], executor: "reviewer", reviewerId: "reviewer" },
    ];
    service.createTask({ taskId: "fresh-round", steps });
    service.completeStep({ taskId: "fresh-round", stepId: "work" });
    service.decideReview(
      { taskId: "fresh-round", stepId: "check", attempt: 1, decision: "approve" },
      { actorId: "reviewer" },
    );
    expect(service.getTask("fresh-round")).toMatchObject({
      stepRuns: { work: { attempt: 1 }, check: { status: "approved" } },
    });

    const fresh = service.startRound({ taskId: "fresh-round", steps, consumptionRecording: true });
    expect(fresh.task.consumptionRecording).toBe(true);
    expect(service.getTask("fresh-round")).toMatchObject({
      stepRuns: { work: { attempt: 2, status: "pending" }, check: { status: "pending" } },
      reviews: [{ stepId: "check", attempt: 1, status: "approved" }],
    });
    expect(service.listOpenReviews()).toEqual([]);

    service.completeStep({ taskId: "fresh-round", stepId: "work" });
    expect(service.listOpenReviews()).toMatchObject([
      { taskId: "fresh-round", stepId: "check", attempt: 2 },
    ]);
    expect(
      errorOf(() =>
        service.decideReview(
          { taskId: "fresh-round", stepId: "check", attempt: 1, decision: "approve" },
          { actorId: "reviewer" },
        ),
      ),
    ).toMatchObject({ code: "review_not_open" });
    service.decideReview(
      { taskId: "fresh-round", stepId: "check", attempt: 2, decision: "approve" },
      { actorId: "reviewer" },
    );
    expect(service.getReviewHistory({ taskId: "fresh-round", stepId: "check" })).toMatchObject([
      { attempt: 1, status: "approved" },
      { attempt: 2, status: "approved" },
    ]);
  });
});
