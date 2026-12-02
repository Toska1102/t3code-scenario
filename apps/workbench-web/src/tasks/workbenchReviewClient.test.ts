import { expect, it } from "vite-plus/test";
import { installWorkbenchTransport } from "../http";
import { fetchTaskReviewSnapshot } from "./workbenchReviewClient";

const task = {
  task: { taskId: "task-1", steps: [] },
  stepRuns: {},
  reviews: [],
  version: 0,
};

it.each([
  { canOperate: "false", actionableReviewCount: 0 },
  { canOperate: false, actionableReviewCount: "0" },
  { canOperate: true, actionableReviewCount: -1 },
])("rejects invalid review authority fields %j", async (fields) => {
  const restore = installWorkbenchTransport(async () =>
    Response.json({ currentUserId: "reviewer", task, ...fields }),
  );
  try {
    await expect(fetchTaskReviewSnapshot("/api", "task-1")).rejects.toThrow();
  } finally {
    restore();
  }
});

it.each([
  { ...task, task: { taskId: "task-1" } },
  {
    ...task,
    task: { taskId: "task-1", steps: [{ stepId: "draft", dependsOn: null, executor: "Agent" }] },
    stepRuns: { draft: { stepId: "draft", status: "pending", attempt: 1 } },
  },
  {
    ...task,
    reviews: [{ taskId: "task-1", stepId: "draft", attempt: 1, status: "approved" }],
  },
])("rejects malformed review state %j", async (state) => {
  const restore = installWorkbenchTransport(async () =>
    Response.json({ currentUserId: "reviewer", task: state }),
  );
  try {
    await expect(fetchTaskReviewSnapshot("/api", "task-1")).rejects.toThrow(
      "评审身份或任务数据不完整，请重新读取。",
    );
  } finally {
    restore();
  }
});

it("retains archived review records and defaults omitted legacy summary fields", async () => {
  const reviews = [
    {
      taskId: "task-1",
      stepId: "previous-step",
      attempt: 1,
      status: "invalidated",
      assignedReviewerId: "reviewer",
      decidedByActorId: "deputy",
      outputAttempts: { draft: 1 },
    },
  ];
  const restore = installWorkbenchTransport(async () =>
    Response.json({ currentUserId: "reviewer", task: { ...task, reviews } }),
  );
  try {
    await expect(fetchTaskReviewSnapshot("/api", "task-1")).resolves.toMatchObject({
      currentUserId: "reviewer",
      canOperate: true,
      actionableReviewCount: 0,
      reviews,
    });
  } finally {
    restore();
  }
});
