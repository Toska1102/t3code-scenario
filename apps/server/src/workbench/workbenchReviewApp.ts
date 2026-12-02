import type { WorkbenchTaskReviewSummary } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import {
  WorkbenchReviewError,
  type DecideReviewActor,
  type DecideReviewInput,
  type WorkbenchReviewQueueEntry,
  type WorkbenchReviewService,
} from "../../../../packages/workbench-core/src/tasks/workbenchReviewService.ts";
import type {
  WorkbenchReviewRecord,
  WorkbenchTaskReviewState,
} from "../../../../packages/workbench-core/src/tasks/workbenchReviewMemoryStore.ts";
import { isSqliteBusy } from "./workbenchSqlite.ts";

/**
 * App port the server's HTTP/WS transport mounts: derive `authenticatedUserId`
 * from the session middleware and forward the parsed JSON body. Mount points:
 * handleQueue reads the personal queue, handleTaskSnapshot reads one task,
 * handleDecide writes a review decision.
 */

export interface WorkbenchReviewRequest<Body = unknown> {
  /** From the server's auth session; null when the caller is anonymous. */
  authenticatedUserId: string | null;
  body?: Body;
}

export interface WorkbenchReviewErrorBody {
  error: { code: string; message: string };
}

export type WorkbenchReviewAppResponse<Body> =
  | { status: 200; body: Body }
  | { status: 401 | 400 | 403 | 404 | 409 | 422; body: WorkbenchReviewErrorBody };

export interface WorkbenchReviewOperationFailed {
  _tag: "ReviewOperationFailed";
  cause: unknown;
}

export interface WorkbenchReviewApp {
  handleQueue(
    request: WorkbenchReviewRequest,
  ): Effect.Effect<
    WorkbenchReviewAppResponse<{ reviews: WorkbenchReviewQueueEntry[] }>,
    WorkbenchReviewOperationFailed
  >;
  handleTaskSnapshot(
    request: WorkbenchReviewRequest & { taskId: string; canOperate: boolean },
  ): Effect.Effect<
    WorkbenchReviewAppResponse<WorkbenchTaskReviewSummary & { task: WorkbenchTaskReviewState }>,
    WorkbenchReviewOperationFailed
  >;
  handleDecide(
    request: WorkbenchReviewRequest,
  ): Effect.Effect<
    WorkbenchReviewAppResponse<{ review: WorkbenchReviewRecord }>,
    WorkbenchReviewOperationFailed
  >;
}

export type WorkbenchReviewRuntime = (
  taskId: string,
) => Effect.Effect<
  | { kind: "goal" }
  | { kind: "manual"; projectId?: string; run?: { status: string; retired: boolean } }
>;

const ERROR_STATUS: Record<string, 400 | 403 | 404 | 409 | 422> = {
  invalid_request: 400,
  wrong_reviewer: 403,
  unknown_task: 404,
  unknown_step: 404,
  review_not_open: 409,
  review_read_only: 409,
  idempotency_conflict: 409,
  invalid_step_completion: 409,
  blank_reason: 422,
  invalid_return_target: 422,
};

function errorResponse(error: WorkbenchReviewError): WorkbenchReviewAppResponse<never> {
  return {
    status: ERROR_STATUS[error.code] ?? 400,
    body: { error: { code: error.code, message: error.message } },
  };
}

function reviewResponse<Body>(action: () => Body) {
  return Effect.try({
    try: (): WorkbenchReviewAppResponse<Body> => {
      try {
        return { status: 200, body: action() };
      } catch (error) {
        if (error instanceof WorkbenchReviewError) return errorResponse(error);
        throw error;
      }
    },
    catch: (cause): WorkbenchReviewOperationFailed => ({ _tag: "ReviewOperationFailed", cause }),
  });
}

const retryBusy = <A>(action: Effect.Effect<A, WorkbenchReviewOperationFailed>) =>
  action.pipe(
    Effect.retry({
      while: (error) => isSqliteBusy(error.cause),
      schedule: Schedule.spaced("25 millis"),
      times: 200,
    }),
  );

export function createWorkbenchReviewApp(deps: {
  service: WorkbenchReviewService;
  runtime: WorkbenchReviewRuntime;
  decideReview?: (
    projectId: string | undefined,
    input: DecideReviewInput,
    actor: DecideReviewActor,
  ) => WorkbenchReviewRecord;
  wakeAfterDecision?: Effect.Effect<void>;
}): WorkbenchReviewApp {
  const { service } = deps;
  const canResume = (runtime: Effect.Success<ReturnType<WorkbenchReviewRuntime>>) => {
    if (runtime.kind === "goal") return true;
    const run = runtime.run;
    return !!run && !run.retired && (run.status === "running" || run.status === "waiting");
  };

  function requireActor(request: WorkbenchReviewRequest): WorkbenchReviewAppResponse<never> | null {
    if (!request.authenticatedUserId) {
      return {
        status: 401,
        body: { error: { code: "unauthenticated", message: "Sign in to see workbench reviews" } },
      };
    }
    return null;
  }

  return {
    handleQueue(request) {
      const denied = requireActor(request);
      if (denied) return Effect.succeed(denied);
      // The personal pending queue counts by assigned reviewer (D04); deputies act
      // through decide, which audits them separately.
      return retryBusy(
        reviewResponse(() => ({
          reviews: service.listOpenReviews({ reviewerId: request.authenticatedUserId! }),
        })),
      );
    },

    handleTaskSnapshot: Effect.fn("WorkbenchReview.getTaskSnapshot")(function* (
      request: WorkbenchReviewRequest & { taskId: string; canOperate: boolean },
    ) {
      const denied = requireActor(request);
      if (denied) return denied;
      const canOperate = request.canOperate && canResume(yield* deps.runtime(request.taskId));
      return yield* reviewResponse(() =>
        service.getTaskSnapshot(request.taskId, request.authenticatedUserId!, canOperate),
      );
    }, retryBusy),

    handleDecide: Effect.fn("WorkbenchReview.decide")(
      function* (request: WorkbenchReviewRequest) {
        const denied = requireActor(request);
        if (denied) return denied;
        const body =
          typeof request.body === "object" && request.body !== null && !Array.isArray(request.body)
            ? (request.body as Record<string, unknown>)
            : undefined;
        const taskId = typeof body?.taskId === "string" ? body.taskId : undefined;
        const stepId = typeof body?.stepId === "string" ? body.stepId : undefined;
        const attempt = typeof body?.attempt === "number" ? body.attempt : undefined;
        const decision =
          body?.decision === "approve" || body?.decision === "return" ? body.decision : undefined;
        const reason = typeof body?.reason === "string" ? body.reason : undefined;
        const returnToStepId =
          typeof body?.returnToStepId === "string" ? body.returnToStepId : undefined;
        const requestId = typeof body?.requestId === "string" ? body.requestId : undefined;
        if (
          !taskId ||
          !stepId ||
          attempt === undefined ||
          !Number.isSafeInteger(attempt) ||
          attempt < 1 ||
          !decision ||
          (body?.requestId !== undefined && !requestId?.trim())
        ) {
          return {
            status: 400,
            body: {
              error: {
                code: "invalid_request",
                message: "taskId, stepId, attempt and decision are required",
              },
            },
          } satisfies WorkbenchReviewAppResponse<never>;
        }
        const input: DecideReviewInput = {
          taskId,
          stepId,
          attempt,
          decision,
          ...(reason === undefined ? {} : { reason }),
          ...(returnToStepId === undefined ? {} : { returnToStepId }),
          ...(requestId === undefined ? {} : { requestId }),
        };
        const actor = { actorId: request.authenticatedUserId! };
        const runtime = yield* deps.runtime(taskId);
        return yield* reviewResponse(() => {
          if (canResume(runtime)) {
            const projectId = runtime.kind === "manual" ? runtime.projectId : undefined;
            return {
              review:
                deps.decideReview?.(projectId, input, actor) ?? service.decideReview(input, actor),
            };
          }
          const receipt = service.replayDecision(input, actor);
          if (receipt) return { review: receipt };
          throw new WorkbenchReviewError("review_read_only", "This task can no longer resume.");
        });
      },
      retryBusy,
      Effect.tap((response) =>
        response.status === 200 ? (deps.wakeAfterDecision ?? Effect.void) : Effect.void,
      ),
    ),
  };
}
