// The workbench's fixed trusted executor. Every workbench task runs as a run of this one
// workflow, at this exact version, reading a structured snapshot the dispatch transaction pinned:
// the executor never sees the business workflow's code, only validated data. A change to how
// tasks execute is a new version registered beside this one, never an edit here.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ExecutorFileReference, WorkbenchTaskMaterials } from "@t3tools/contracts";
import type { WorkbenchDispatchStore } from "../workbench/WorkbenchDispatchStore.ts";
import { WorkbenchRuntimeReviews } from "../workbench/WorkbenchRuntimeReviews.ts";
import { WorkbenchFiles } from "../workbench/files/WorkbenchFiles.ts";
import * as Workflows from "./Workflows.ts";
import { WorkflowAgentError, WorkflowAgents } from "./WorkflowAgents.ts";

import { agent, ask } from "./workflowAgent.ts";
import { RunContext, stop, workflow } from "./workflow.ts";
import {
  DispatchInput,
  ExecutionSnapshot,
  EXECUTOR_NAME,
  EXECUTOR_VERSION,
  ExecutorOutcome,
  SnapshotStep,
} from "../workbench/WorkbenchSchema.ts";

/** The payload a dispatch hands the executor: the pinned snapshot and the form's values. */
export class ExecutorPayload extends Schema.Class<ExecutorPayload>("ExecutorPayload")({
  snapshot: ExecutionSnapshot,
  input: DispatchInput,
  materials: Schema.optional(WorkbenchTaskMaterials),
}) {}

const runnablePayload = ExecutorPayload.check(
  Schema.makeFilter((payload) => payloadProblem(payload) ?? true),
);

type AuthorizeStart = (
  payload: unknown,
  key: string,
  runId?: string,
) => Effect.Effect<void, Workflows.WorkflowInputError>;

const samePayload = Schema.toEquivalence(ExecutorPayload);

export const authorizeWorkbenchStart = (store: WorkbenchDispatchStore["Service"]): AuthorizeStart =>
  Effect.fn("workbenchExecutor.authorizeStart")(function* (input, key, runId) {
    const refused = () =>
      new Workflows.WorkflowInputError({
        problem: "The trusted executor requires the exact registered workbench dispatch.",
      });
    const payload = yield* Schema.decodeUnknownEffect(runnablePayload)(input).pipe(
      Effect.mapError(refused),
    );
    if (payload.materials === undefined) return yield* refused();
    const task = yield* store.get(payload.materials.taskId).pipe(Effect.mapError(refused));
    if (
      task.dispatchKey !== key ||
      task.executorName !== EXECUTOR_NAME ||
      task.executorVersion !== EXECUTOR_VERSION ||
      task.submittedBy === undefined ||
      task.workflowVersionId !== task.snapshot.workflowVersionId ||
      (runId !== undefined && task.runId !== undefined && task.runId !== runId) ||
      !samePayload(
        payload,
        new ExecutorPayload({
          snapshot: task.snapshot,
          input: task.input,
          materials: {
            taskId: task.taskId,
            projectId: task.projectId,
            ownerId: task.submittedBy,
            materialIds: task.materialIds ?? [],
          },
        }),
      )
    )
      return yield* refused();
    if (
      task.snapshot.review !== undefined &&
      (!task.snapshot.review.reviewerId?.trim() || !task.snapshot.review.ownerNodeId?.trim())
    ) {
      return yield* new Workflows.WorkflowInputError({
        problem: "The review needs a pinned reviewer and owner node.",
      });
    }
  });

export const guardWorkbenchStarts = (
  service: Workflows.Workflows["Service"],
  authorize: AuthorizeStart,
) =>
  Workflows.Workflows.of({
    ...service,
    start: Effect.fn("workbenchExecutor.start")(function* (name, input, options) {
      if (name === EXECUTOR_NAME) {
        if (
          options.parent !== undefined ||
          (options.version !== undefined && options.version !== EXECUTOR_VERSION)
        ) {
          return yield* new Workflows.WorkflowInputError({
            problem:
              "The trusted executor only accepts top-level registered dispatches at its pinned version.",
          });
        }
        yield* authorize(input, options.idempotencyKey);
      }
      return yield* service.start(name, input, options);
    }),
  });

export const guardWorkbenchAgents = (
  service: WorkflowAgents["Service"],
  checkStep: (step: SnapshotStep) => Effect.Effect<void, WorkflowAgentError>,
) =>
  WorkflowAgents.of({
    ...service,
    start: Effect.fn("workbenchExecutor.checkStep")(function* (input) {
      if (input.origin.workflow === EXECUTOR_NAME) {
        if (input.model === undefined)
          return yield* new WorkflowAgentError({
            reason: "A workbench step must pin its provider instance and model.",
          });
        yield* checkStep({
          id: input.origin.step,
          name: input.title,
          agentInstanceId: input.model.instanceId,
          model: input.model.model,
          brief: input.prompt,
        });
      }
      return yield* service.start(input);
    }),
  });

/** Fill a step brief's `{fieldId}` placeholders from the dispatch input. */
const fillBrief = (brief: string, input: DispatchInput): string =>
  brief.replace(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g, (whole, id: string) => input[id] ?? whole);

/** How `steps` order by dependency: layers of steps whose upstream are all in earlier layers. */
export const layersOf = (
  steps: ReadonlyArray<SnapshotStep>,
): ReadonlyArray<ReadonlyArray<SnapshotStep>> | string => {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const depth = new Map<string, number>();
  const depthOf = (id: string, trail: ReadonlyArray<string>): number | string => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    const step = byId.get(id);
    if (step === undefined) return `step "${id}" does not exist`;
    if (trail.includes(id)) return `step "${id}" depends on itself`;
    let deepest = 0;
    for (const up of step.dependsOn ?? []) {
      const found = depthOf(up, [...trail, id]);
      if (typeof found === "string") return found;
      deepest = Math.max(deepest, found + 1);
    }
    depth.set(id, deepest);
    return deepest;
  };
  for (const step of steps) {
    const found = depthOf(step.id, []);
    if (typeof found === "string") return found;
  }
  const layers: Array<Array<SnapshotStep>> = [];
  for (const step of steps) {
    const at = depth.get(step.id)!;
    (layers[at] ??= []).push(step);
  }
  return layers.map((layer) => [...layer]);
};

const payloadProblem = ({ snapshot, input, materials }: ExecutorPayload): string | undefined => {
  if (
    ![snapshot.workflowVersionId, snapshot.teamId, snapshot.projectId].every((value) =>
      value.trim(),
    )
  )
    return "The snapshot must pin a workflow version, team and project";
  if (materials !== undefined && materials.projectId !== snapshot.projectId)
    return "Materials belong to another project";
  if (snapshot.steps.length === 0) return "The workflow snapshot has no execution steps";
  if (new Set(snapshot.steps.map((entry) => entry.id)).size !== snapshot.steps.length)
    return "Execution step IDs must be unique";
  if ((snapshot.hardLimits?.length ?? 0) > 0)
    return "The runtime cannot enforce the snapshot's hard limits";
  const layers = layersOf(snapshot.steps);
  if (typeof layers === "string") return layers;
  for (const entry of snapshot.steps) {
    if (![entry.agentInstanceId, entry.model, entry.brief].every((value) => value.trim()))
      return `Step "${entry.id}" must pin an instance, model and brief`;
    const available = new Set([...Object.keys(input), ...(entry.dependsOn ?? [])]);
    for (const match of entry.brief.matchAll(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g)) {
      if (!available.has(match[1]!))
        return `Step "${entry.id}" has an unresolved input "${match[1]}"`;
    }
  }
  if (snapshot.review !== undefined) {
    const review = snapshot.review;
    if (!snapshot.steps.some((entry) => entry.id === review.stepId))
      return "The review's execution step does not exist";
    if (snapshot.steps.some((entry) => entry.dependsOn?.includes(review.stepId)))
      return "Only a terminal human review is supported";
    if (
      !review.title.trim() ||
      (review.reviewerId !== undefined && !review.reviewerId.trim()) ||
      (review.ownerNodeId !== undefined && !review.ownerNodeId.trim())
    )
      return "The review identity and title must not be blank";
  }
};

const attemptName = (kind: string, id: string, attempt: number) =>
  `${kind}/${id}${attempt === 1 ? "" : `/attempt/${attempt}`}`;

const stepOutput = Schema.Struct({
  text: Schema.String,
  files: Schema.Array(ExecutorFileReference).check(Schema.isMaxLength(20)),
});
const agentOutput = Schema.Union([Schema.String, stepOutput]);

const verifiedOutput = (
  value: typeof agentOutput.Type,
  materials: WorkbenchTaskMaterials | undefined,
  files: Option.Option<WorkbenchFiles["Service"]>,
) =>
  Effect.gen(function* () {
    if (typeof value === "string") return { text: value, files: [] };
    const verified = yield* Effect.forEach(value.files, (reference) =>
      Effect.gen(function* () {
        if (materials === undefined || Option.isNone(files))
          return yield* stop("File output requires the trusted task material service.");
        const request = {
          projectId: materials.projectId,
          materialId: reference.materialId,
          actor: { kind: "workbench-admin" as const, userId: materials.ownerId },
        };
        const material = yield* files.value.read({ ...request, taskId: materials.taskId }).pipe(
          Effect.catch(() => files.value.read(request)),
          Effect.catch(() =>
            stop("An output file is not an accessible staged or task-scoped material."),
          ),
        );
        return { materialId: material.materialId, name: material.name };
      }),
    );
    return { text: value.text, files: verified };
  });

const runStep = (
  step: SnapshotStep,
  values: DispatchInput,
  projectId: string,
  materials?: WorkbenchTaskMaterials,
  attempt = 1,
  feedback?: { reason: string; previousOutput: string },
) =>
  agent(attemptName("step", step.id, attempt), {
    brief: `${fillBrief(step.brief, values)}${feedback === undefined ? "" : `\n\n${JSON.stringify({ review: feedback })}`}`,
    project: projectId,
    ...(materials === undefined ? {} : { materials }),
    model: { instanceId: step.agentInstanceId, model: step.model },
    returns: agentOutput,
  });

export const makeWorkbenchExecutor = (
  authorize?: AuthorizeStart,
  reviews?: WorkbenchRuntimeReviews["Service"],
) =>
  workflow(
    EXECUTOR_NAME,
    {
      version: EXECUTOR_VERSION,
      payload: runnablePayload,
      returns: ExecutorOutcome,
      asks: { review: "Review" },
    },
    Effect.fn("workbenchExecutor")(function* (payload) {
      if (authorize !== undefined) {
        const context = yield* RunContext;
        const run = yield* context.store.run(context.runId);
        if (run === undefined || run.parent_run_id !== null)
          return yield* stop("Unregistered workbench execution.");
        yield* authorize(payload, run.idempotency_key, context.runId).pipe(
          Effect.catch((error) => stop(error.message)),
        );
      }
      const { snapshot, input } = payload;
      const businessReview =
        payload.materials !== undefined && reviews !== undefined
          ? { service: reviews, taskId: payload.materials.taskId }
          : undefined;
      if (snapshot.review !== undefined && authorize !== undefined && businessReview === undefined)
        return yield* stop("The trusted review service is unavailable.");
      if (businessReview !== undefined)
        yield* businessReview.service.ensure(businessReview.taskId, snapshot);
      const fileService = yield* Effect.serviceOption(WorkbenchFiles);
      const layers = layersOf(snapshot.steps);
      if (typeof layers === "string")
        return yield* stop(`The workflow snapshot is not runnable: ${layers}.`);
      const outputs = new Map<string, typeof stepOutput.Type>();
      const attempts = new Map<string, number>();
      const feedback = new Map<string, { reason: string; previousOutput: string }>();
      let reviewAttempt = 1;
      while (true) {
        for (const layer of layers) {
          yield* Effect.forEach(
            layer.filter((entry) => !outputs.has(entry.id)),
            (entry) => {
              const values = { ...input };
              for (const up of entry.dependsOn ?? []) {
                const output = outputs.get(up)!;
                values[up] = output.files.length === 0 ? output.text : JSON.stringify(output);
              }
              return Effect.tap(
                runStep(
                  entry,
                  values,
                  snapshot.runtimeProjectId ?? snapshot.projectId,
                  payload.materials,
                  attempts.get(entry.id) ?? 1,
                  feedback.get(entry.id),
                ),
                ({ value }) =>
                  Effect.gen(function* () {
                    outputs.set(
                      entry.id,
                      yield* verifiedOutput(value, payload.materials, fileService),
                    );
                    if (businessReview !== undefined)
                      yield* businessReview.service.complete(
                        businessReview.taskId,
                        entry.id,
                        attempts.get(entry.id) ?? 1,
                      );
                  }),
              );
            },
            { concurrency: "unbounded", discard: true },
          );
        }
        const review = snapshot.review;
        if (review === undefined) break;
        const ancestors = new Set([review.stepId]);
        for (const layer of [...layers].reverse()) {
          for (const entry of layer)
            if (ancestors.has(entry.id)) for (const up of entry.dependsOn ?? []) ancestors.add(up);
        }
        const returnTargets = snapshot.steps
          .filter((entry) => ancestors.has(entry.id))
          .map((entry) => entry.id);
        const prior =
          businessReview === undefined
            ? Option.none()
            : yield* businessReview.service.decision(
                businessReview.taskId,
                review.stepId,
                reviewAttempt,
              );
        const verdict = Option.isSome(prior)
          ? Option.some({ choice: "durable" })
          : yield* ask(attemptName("review", review.stepId, reviewAttempt), {
              title: review.title,
              kind: "review",
              data: {
                stepId: review.stepId,
                attempt: reviewAttempt,
                output: outputs.get(review.stepId)!.text,
                files: outputs.get(review.stepId)!.files,
                returnTargets,
                ...(payload.materials === undefined ? {} : { taskId: payload.materials.taskId }),
                ...(review.reviewerId === undefined ? {} : { reviewerId: review.reviewerId }),
                ...(review.ownerNodeId === undefined ? {} : { ownerNodeId: review.ownerNodeId }),
              },
              choices: [
                { value: "approve", description: "通过该产出" },
                { value: "return", description: "退回该产出", requireReason: true },
                ...returnTargets.map((id) => ({ value: `return:${id}`, requireReason: true })),
              ],
            });
        if (Option.isNone(verdict)) return yield* stop("The review timed out without a verdict.");
        let decision: { choice: string; reason?: string } = verdict.value;
        if (businessReview !== undefined) {
          const durable = yield* businessReview.service.decision(
            businessReview.taskId,
            review.stepId,
            reviewAttempt,
          );
          if (Option.isNone(durable))
            return yield* stop(
              "A runtime answer cannot replace the durable business review decision.",
            );
          const record = durable.value;
          if (
            record.taskId !== businessReview.taskId ||
            record.stepId !== `review/${review.stepId}` ||
            record.attempt !== reviewAttempt ||
            record.assignedReviewerId !== review.reviewerId
          )
            return yield* stop("The durable review does not belong to this output attempt.");
          decision =
            record.status === "approved"
              ? { choice: "approve" }
              : {
                  choice: `return:${record.returnToStepId}`,
                  ...(record.reason === undefined ? {} : { reason: record.reason }),
                };
        }
        if (decision.choice === "approve") break;
        const target =
          decision.choice === "return" ? review.stepId : decision.choice.slice("return:".length);
        if (!ancestors.has(target) || !decision.reason?.trim())
          return yield* stop("The review return target or reason is invalid.");
        const affected = new Set([target]);
        for (const layer of layers) {
          for (const entry of layer)
            if (entry.dependsOn?.some((up) => affected.has(up))) affected.add(entry.id);
        }
        for (const id of affected) {
          feedback.set(id, {
            reason: decision.reason,
            previousOutput: JSON.stringify(outputs.get(id)!),
          });
          outputs.delete(id);
          attempts.set(id, (attempts.get(id) ?? 1) + 1);
        }
        reviewAttempt++;
      }
      // The formal text is the sinks' output: steps nothing downstream depends on, in the
      // snapshot's order, so a wide task still reads as one deliverable.
      const sinkIds = new Set(
        snapshot.steps
          .filter((step) => !snapshot.steps.some((other) => other.dependsOn?.includes(step.id)))
          .map((step) => step.id),
      );
      const text = snapshot.steps
        .filter((step) => sinkIds.has(step.id))
        .map((step) => outputs.get(step.id)?.text ?? "")
        .join("\n\n");
      const files = [
        ...new Map(
          snapshot.steps
            .filter((step) => sinkIds.has(step.id))
            .flatMap((step) => outputs.get(step.id)!.files)
            .map((file) => [file.materialId, file]),
        ).values(),
      ];
      if (files.length > 20) return yield* stop("The formal result has too many files.");
      return new ExecutorOutcome({
        summary: snapshot.workflowVersionId,
        text,
        ...(files.length === 0 ? {} : { files }),
      });
    }),
  );

export const workbenchExecutor = makeWorkbenchExecutor();
