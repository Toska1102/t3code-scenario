import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { createWorkbenchReviewService } from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import { createWorkbenchReviewMemoryStore } from "../../../../packages/workbench-core/src/tasks/workbenchReviewMemoryStore.ts";

import { createWorkbenchReviewApp } from "./workbenchReviewApp.ts";

function createApp() {
  const service = createWorkbenchReviewService({ store: createWorkbenchReviewMemoryStore() });
  const app = createWorkbenchReviewApp({
    service,
    runtime: () => Effect.succeed({ kind: "goal" }),
  });
  service.createTask({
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
  service.completeStep({ taskId: "task-025", stepId: "criteria" });
  service.completeStep({ taskId: "task-025", stepId: "firstScreen" });
  service.completeStep({ taskId: "task-025", stepId: "summarize" });
  return app;
}

describe("workbench review app port", () => {
  it.effect("rejects unauthenticated requests", () =>
    Effect.gen(function* () {
      const app = createApp();
      const response = yield* app.handleQueue({ authenticatedUserId: null });
      expect(response).toMatchObject({ status: 401, body: { error: { code: "unauthenticated" } } });
    }),
  );

  it.effect("scopes the visible pending queue to the authenticated reviewer (D04)", () =>
    Effect.gen(function* () {
      const app = createApp();
      const response = yield* app.handleQueue({ authenticatedUserId: "user-hr" });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        reviews: [{ taskId: "task-025", stepId: "secondReview", assignedReviewerId: "user-hr" }],
      });
      const other = yield* app.handleQueue({ authenticatedUserId: "user-other" });
      expect(other.body).toMatchObject({ reviews: [] });
    }),
  );

  it.effect("takes the actor from authentication, never from the payload (D03)", () =>
    Effect.gen(function* () {
      const app = createApp();
      const response = yield* app.handleDecide({
        authenticatedUserId: "user-deputy",
        // A client claiming someone else's identity must not change who acted.
        body: {
          taskId: "task-025",
          stepId: "secondReview",
          attempt: 1,
          decision: "approve",
          actorId: "user-hr",
        },
      });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        review: { assignedReviewerId: "user-hr", decidedByActorId: "user-deputy" },
      });
    }),
  );

  it.effect("maps a stale duplicate decision to a conflict error", () =>
    Effect.gen(function* () {
      const app = createApp();
      yield* app.handleDecide({
        authenticatedUserId: "user-hr",
        body: { taskId: "task-025", stepId: "secondReview", attempt: 1, decision: "approve" },
      });
      const response = yield* app.handleDecide({
        authenticatedUserId: "user-hr",
        body: { taskId: "task-025", stepId: "secondReview", attempt: 1, decision: "approve" },
      });
      expect(response).toMatchObject({
        status: 409,
        body: { error: { code: "review_not_open" } },
      });
    }),
  );

  it.effect("maps validation failures to meaningful error codes", () =>
    Effect.gen(function* () {
      const app = createApp();
      expect(
        yield* app.handleDecide({
          authenticatedUserId: "user-hr",
          body: {
            taskId: "task-025",
            stepId: "secondReview",
            attempt: 1,
            decision: "return",
            reason: "  ",
            returnToStepId: "firstScreen",
          },
        }),
      ).toMatchObject({ status: 422, body: { error: { code: "blank_reason" } } });
      expect(
        yield* app.handleDecide({
          authenticatedUserId: "user-hr",
          body: {
            taskId: "task-025",
            stepId: "secondReview",
            attempt: 1,
            decision: "return",
            reason: "标准不对",
            returnToStepId: "not-a-step",
          },
        }),
      ).toMatchObject({ status: 422, body: { error: { code: "invalid_return_target" } } });
      expect(
        yield* app.handleDecide({
          authenticatedUserId: "user-hr",
          body: { taskId: "task-404", stepId: "secondReview", attempt: 1, decision: "approve" },
        }),
      ).toMatchObject({ status: 404, body: { error: { code: "unknown_task" } } });
    }),
  );

  it.effect("rejects malformed decision payloads", () =>
    Effect.gen(function* () {
      const app = createApp();
      expect(
        yield* app.handleDecide({ authenticatedUserId: "user-hr", body: { decision: "approve" } }),
      ).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
    }),
  );
});
