import { expect, it } from "vite-plus/test";
import { installWorkbenchTransport } from "../http";
import { fetchTaskReviewSnapshot } from "./workbenchReviewClient";

const task = {
  task: { taskId: "task-1", steps: [] },
  stepRuns: {},
  reviews: [],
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

it("reads legacy snapshots when the review authority fields are absent", async () => {
  const restore = installWorkbenchTransport(async () =>
    Response.json({ currentUserId: "reviewer", task }),
  );
  try {
    await expect(fetchTaskReviewSnapshot("/api", "task-1")).resolves.toMatchObject({
      currentUserId: "reviewer",
      canOperate: true,
      actionableReviewCount: 0,
      reviews: [],
    });
  } finally {
    restore();
  }
});
