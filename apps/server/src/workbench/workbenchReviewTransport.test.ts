import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthSettingsWriteScope,
} from "@t3tools/contracts";

import { createWorkbenchReviewService } from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import { createWorkbenchReviewMemoryStore } from "../../../../packages/workbench-core/src/tasks/workbenchReviewMemoryStore.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { makeReviewOperations } from "./WorkbenchRuntimeReviews.ts";
import { createWorkbenchReviewHttpLayer } from "./workbenchReviewHttp.ts";

const createApp = Effect.gen(function* () {
  const service = createWorkbenchReviewService({ store: createWorkbenchReviewMemoryStore() });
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
  const auth = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    authenticateHttpRequest(request) {
      const subject = request.headers["x-test-reviewer"];
      return subject
        ? Effect.succeed({
            subject,
            sessionId: AuthSessionId.make(subject),
            method: "browser-session-cookie",
            scopes: [
              AuthSettingsWriteScope,
              AuthOrchestrationReadScope,
              AuthOrchestrationOperateScope,
            ],
          })
        : Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}));
    },
    workbenchReviewerId: ({ subject }) => Effect.succeed(subject),
  });
  const { handler } = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        createWorkbenchReviewHttpLayer(makeReviewOperations(service)).pipe(
          Layer.provideMerge(auth),
          Layer.provideMerge(HttpServer.layerServices),
        ),
        { disableLogger: true },
      ),
    ),
    (web) => Effect.promise(web.dispose),
  );
  return (actorId: string | null, body?: unknown) =>
    Effect.promise(async () => {
      const path = body === undefined ? "reviews" : "reviews/decide";
      const response = await handler(
        new Request(`http://localhost/api/workbench/${path}`, {
          headers: {
            ...(actorId ? { "x-test-reviewer": actorId } : {}),
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
        }),
      );
      return { status: response.status, body: (await response.json()) as unknown };
    });
});

describe("workbench review HTTP transport", () => {
  it.effect("rejects unauthenticated requests", () =>
    Effect.gen(function* () {
      const send = yield* createApp;
      const response = yield* send(null);
      expect(response).toMatchObject({ status: 401, body: { code: "auth_invalid" } });
    }),
  );

  it.effect("scopes the visible pending queue to the authenticated reviewer (D04)", () =>
    Effect.gen(function* () {
      const send = yield* createApp;
      const response = yield* send("user-hr");
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        reviews: [{ taskId: "task-025", stepId: "secondReview", assignedReviewerId: "user-hr" }],
      });
      const other = yield* send("user-other");
      expect(other.body).toMatchObject({ reviews: [] });
    }),
  );

  it.effect("takes the actor from authentication, never from the payload (D03)", () =>
    Effect.gen(function* () {
      const send = yield* createApp;
      const response = yield* send("user-deputy", {
        taskId: "task-025",
        stepId: "secondReview",
        attempt: 1,
        decision: "approve",
        actorId: "user-hr",
      });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        review: { assignedReviewerId: "user-hr", decidedByActorId: "user-deputy" },
      });
    }),
  );

  it.effect("maps a stale duplicate decision to a conflict error", () =>
    Effect.gen(function* () {
      const send = yield* createApp;
      const input = { taskId: "task-025", stepId: "secondReview", attempt: 1, decision: "approve" };
      yield* send("user-hr", input);
      const response = yield* send("user-hr", input);
      expect(response).toMatchObject({
        status: 409,
        body: { error: { code: "review_not_open" } },
      });
    }),
  );

  it.effect("maps validation failures to meaningful error codes", () =>
    Effect.gen(function* () {
      const send = yield* createApp;
      const input = { taskId: "task-025", stepId: "secondReview", attempt: 1 };
      expect(
        yield* send("user-hr", {
          ...input,
          decision: "return",
          reason: "  ",
          returnToStepId: "firstScreen",
        }),
      ).toMatchObject({ status: 422, body: { error: { code: "blank_reason" } } });
      expect(
        yield* send("user-hr", {
          ...input,
          decision: "return",
          reason: "标准不对",
          returnToStepId: "not-a-step",
        }),
      ).toMatchObject({ status: 422, body: { error: { code: "invalid_return_target" } } });
      expect(
        yield* send("user-hr", { ...input, taskId: "task-404", decision: "approve" }),
      ).toMatchObject({ status: 404, body: { error: { code: "unknown_task" } } });
    }),
  );

  it.effect("rejects malformed decision payloads", () =>
    Effect.gen(function* () {
      const send = yield* createApp;
      expect(yield* send("user-hr", { decision: "approve" })).toMatchObject({
        status: 400,
        body: { error: { code: "invalid_request" } },
      });
    }),
  );
});
