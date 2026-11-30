// The workbench's fixed trusted executor. Every workbench task runs as a run of this one
// workflow, at this exact version, reading a structured snapshot the dispatch transaction pinned:
// the executor never sees the business workflow's code, only validated data. A change to how
// tasks execute is a new version registered beside this one, never an edit here.
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { ExecutorFileReference, WorkbenchTaskMaterials } from "@t3tools/contracts";
import type { WorkbenchDispatchStore } from "../workbench/WorkbenchDispatchStore.ts";
import type { WorkbenchRuntimeReviews } from "../workbench/WorkbenchRuntimeReviews.ts";
import { WorkbenchFiles } from "../workbench/files/WorkbenchFiles.ts";
import * as Workflows from "./Workflows.ts";
import { AgentTurn, WorkflowAgentError, WorkflowAgents } from "./WorkflowAgents.ts";
import { KeyValues } from "./stepServices.ts";

import { agent, ask } from "./workflowAgent.ts";
import {
  RunContext,
  journaled,
  stop,
  workflow,
  type InRun,
  type WorkflowStop,
} from "./workflow.ts";
import {
  DispatchInput,
  ExecutionSnapshot,
  EXECUTOR_NAME,
  EXECUTOR_VERSION,
  ExecutorOutcome,
  SnapshotStep,
  SnapshotReview,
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
      reviewsOf(task.snapshot).some(
        (review) => !review.reviewerId?.trim() || !review.ownerNodeId?.trim(),
      )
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
        const stepId = /^step\/([A-Za-z][A-Za-z0-9_-]*)(?:\/attempt\/[1-9]\d*)?$/.exec(
          input.origin.step,
        )?.[1];
        if (input.model === undefined || stepId === undefined)
          return yield* new WorkflowAgentError({
            reason: "A workbench step must pin its provider instance and model.",
          });
        yield* checkStep(
          new SnapshotStep({
            id: stepId,
            name: input.title,
            agentInstanceId: input.model.instanceId,
            model: input.model.model,
            brief: input.prompt,
          }),
        );
      }
      return yield* service.start(input);
    }),
  });

/** Fill a step brief's `{fieldId}` placeholders from the dispatch input. */
const fillBrief = (brief: string, input: DispatchInput): string =>
  brief.replace(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g, (whole, id: string) => input[id] ?? whole);

/** How `steps` order by dependency: layers of steps whose upstream are all in earlier layers. */
export const layersOf = <
  Node extends { readonly id: string; readonly dependsOn?: ReadonlyArray<string> | undefined },
>(
  steps: ReadonlyArray<Node>,
): ReadonlyArray<ReadonlyArray<Node>> | string => {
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
  const layers: Array<Array<Node>> = [];
  for (const step of steps) {
    const at = depth.get(step.id)!;
    (layers[at] ??= []).push(step);
  }
  return layers.map((layer) => [...layer]);
};

const reviewsOf = (snapshot: ExecutionSnapshot) =>
  snapshot.reviews ?? (snapshot.review === undefined ? [] : [snapshot.review]);

type ExecutorNode =
  | {
      readonly kind: "execution";
      readonly id: string;
      readonly dependsOn: ReadonlyArray<string>;
      readonly step: SnapshotStep;
    }
  | {
      readonly kind: "review";
      readonly id: string;
      readonly dependsOn: ReadonlyArray<string>;
      readonly review: SnapshotReview;
    };

const nodesOf = (snapshot: ExecutionSnapshot): ReadonlyArray<ExecutorNode> => [
  ...snapshot.steps.map((step) => ({
    kind: "execution" as const,
    id: step.id,
    dependsOn: step.dependsOn ?? [],
    step,
  })),
  ...reviewsOf(snapshot).map((review) => ({
    kind: "review" as const,
    id: review.id ?? `review/${review.stepId}`,
    dependsOn: review.dependsOn ?? [review.stepId],
    review,
  })),
];

const ancestorsOf = (id: string, nodes: ReadonlyArray<ExecutorNode>) => {
  const ancestors = new Set<string>();
  const visit = (current: string) => {
    for (const upstream of nodes.find((node) => node.id === current)?.dependsOn ?? []) {
      if (ancestors.has(upstream)) continue;
      ancestors.add(upstream);
      visit(upstream);
    }
  };
  visit(id);
  return ancestors;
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
  const { deliverable, deliverableStepId } = snapshot;
  if (
    (deliverable !== undefined || deliverableStepId !== undefined) &&
    (!deliverable?.trim() || !snapshot.steps.some((entry) => entry.id === deliverableStepId))
  )
    return "The formal deliverable must have a pinned Agent execution step";
  const nodes = nodesOf(snapshot);
  if (nodes.length === 0) return "The workflow snapshot has no execution or review steps";
  if (new Set(nodes.map((entry) => entry.id)).size !== nodes.length)
    return "Execution step IDs must be unique";
  if ((snapshot.hardLimits?.length ?? 0) > 0)
    return "The runtime cannot enforce the snapshot's hard limits";
  if (snapshot.review !== undefined && snapshot.reviews !== undefined)
    return "Use either review or reviews, not both";
  const layers = layersOf(nodes);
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
  for (const review of reviewsOf(snapshot)) {
    const id = review.id ?? `review/${review.stepId}`;
    if (
      review.stepId !== id &&
      (!snapshot.steps.some((entry) => entry.id === review.stepId) ||
        !ancestorsOf(id, nodes).has(review.stepId))
    )
      return "The review's execution step does not exist";
    if (
      !review.title.trim() ||
      !id.trim() ||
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
const serializeOutput = Schema.encodeSync(Schema.fromJsonString(stepOutput));

const verifiedOutput = Effect.fn("workbenchExecutor.verifiedOutput")(function* (
  value: typeof agentOutput.Type,
  materials: WorkbenchTaskMaterials | undefined,
  files: Option.Option<WorkbenchFiles["Service"]>,
) {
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
  if (verified.length > 0) {
    if (materials === undefined || Option.isNone(files))
      return yield* stop("File output requires the trusted task material service.");
    yield* files.value
      .capture({
        projectId: materials.projectId,
        taskId: materials.taskId,
        actor: { kind: "workbench-admin", userId: materials.ownerId },
        materialIds: [...new Set(verified.map((reference) => reference.materialId))],
      })
      .pipe(Effect.catch(() => stop("The output files could not be captured for review.")));
  }
  return { text: value.text, files: verified };
});

const runStep = (
  step: SnapshotStep,
  values: DispatchInput,
  projectId: string,
  materials?: WorkbenchTaskMaterials,
  attempt = 1,
  feedback?: { reason: string; previousOutput: string },
  deliverable?: string,
) =>
  agent(attemptName("step", step.id, attempt), {
    brief: `${fillBrief(step.brief, values)}${deliverable === undefined ? "" : `\n\nProduce the formal deliverable: ${deliverable}`}${feedback === undefined ? "" : `\n\n${JSON.stringify({ review: feedback })}`}`,
    project: projectId,
    ...(materials === undefined ? {} : { materials }),
    model: { instanceId: step.agentInstanceId, model: step.model },
    returns: agentOutput,
  });

export const makeWorkbenchExecutor = (
  authorize?: AuthorizeStart,
  reviews?: WorkbenchRuntimeReviews["Service"],
) => {
  const definition = workflow(
    EXECUTOR_NAME,
    {
      version: EXECUTOR_VERSION,
      payload: runnablePayload,
      returns: ExecutorOutcome,
      asks: { review: "Review" },
    },
    Effect.fn("workbenchExecutor")(function* (payload) {
      const context = yield* RunContext;
      const keyValues = Context.get(context.forStep("workbench"), KeyValues);
      const agents = yield* WorkflowAgents;
      const attemptKey = (name: string) => `workbench/executor/${context.runId}/${name}`;
      const encodeTurn = Schema.encodeEffect(Schema.fromJsonString(AgentTurn));
      const decodeTurn = Schema.decodeUnknownEffect(Schema.fromJsonString(AgentTurn));
      if (authorize !== undefined) {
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
      if (reviewsOf(snapshot).length > 0 && authorize !== undefined && businessReview === undefined)
        return yield* stop("The trusted review service is unavailable.");
      if (businessReview !== undefined)
        yield* businessReview.service.ensure(businessReview.taskId, snapshot);
      const fileService = yield* Effect.serviceOption(WorkbenchFiles);
      const nodes = nodesOf(snapshot);
      const layers = layersOf(nodes);
      if (typeof layers === "string")
        return yield* stop(`The workflow snapshot is not runnable: ${layers}.`);
      const ordered = layers.flat();
      const outputs = new Map<string, typeof stepOutput.Type>();
      const attempts = new Map<string, number>();
      const feedback = new Map<string, { reason: string; previousOutput: string }>();
      type NodeResult =
        | { readonly kind: "output"; readonly output: typeof stepOutput.Type }
        | { readonly kind: "return"; readonly target: string; readonly reason: string }
        | { readonly kind: "invalidated" };
      const mergeOutputs = (ids: ReadonlyArray<string>): typeof stepOutput.Type => ({
        text: ids
          .map((id) => outputs.get(id)?.text ?? "")
          .filter(Boolean)
          .join("\n\n"),
        files: [
          ...new Map(
            ids
              .flatMap((id) => outputs.get(id)?.files ?? [])
              .map((file) => [file.materialId, file]),
          ).values(),
        ],
      });
      const executeNode = Effect.fn("workbenchExecutor.executeNode")(function* (
        node: ExecutorNode,
        attempt: number,
      ): Effect.fn.Return<NodeResult, WorkflowStop, InRun> {
        if (node.kind === "execution") {
          const name = attemptName("step", node.id, attempt);
          if ((yield* keyValues.get(`${attemptKey(name)}/invalidated`)) !== undefined)
            return { kind: "invalidated" };
          const values = { ...input };
          for (const upstream of node.dependsOn) {
            const output = outputs.get(upstream)!;
            values[upstream] = output.files.length === 0 ? output.text : serializeOutput(output);
          }
          const result = yield* runStep(
            node.step,
            values,
            snapshot.runtimeProjectId ?? snapshot.projectId,
            payload.materials,
            attempt,
            feedback.get(node.id),
            node.id === snapshot.deliverableStepId ? snapshot.deliverable : undefined,
          ).pipe(
            Effect.provideService(WorkflowAgents, {
              ...agents,
              start: (request) =>
                agents.start(request).pipe(
                  Effect.tap((turn) =>
                    encodeTurn(turn).pipe(
                      Effect.flatMap((value) => keyValues.set(`${attemptKey(name)}/turn`, value)),
                      Effect.orDie,
                    ),
                  ),
                  Effect.uninterruptible,
                ),
            }),
          );
          const output = yield* verifiedOutput(result.value, payload.materials, fileService);
          if (businessReview !== undefined)
            yield* businessReview.service.complete(businessReview.taskId, node.id, attempt);
          return { kind: "output", output };
        }
        const review = node.review;
        const key = review.id ?? review.stepId;
        const ancestors = ancestorsOf(node.id, nodes);
        const returnTargets = snapshot.steps
          .filter((entry) => ancestors.has(entry.id))
          .map((entry) => entry.id);
        const output = mergeOutputs(node.dependsOn);
        const verdict = yield* ask(attemptName("review", key, attempt), {
          title: review.title,
          kind: "review",
          data: {
            stepId: review.stepId,
            reviewId: node.id,
            attempt,
            input,
            output: output.text,
            files: output.files.map((file) => ({
              materialId: file.materialId,
              name: file.name ?? file.materialId,
            })),
            returnTargets,
            ...(payload.materials === undefined ? {} : { taskId: payload.materials.taskId }),
            ...(review.reviewerId === undefined ? {} : { reviewerId: review.reviewerId }),
            ...(review.ownerNodeId === undefined ? {} : { ownerNodeId: review.ownerNodeId }),
          },
          choices: [
            { value: "approve", description: "通过该产出" },
            ...(returnTargets.length === 0
              ? []
              : [{ value: "return", description: "退回该产出", requireReason: true }]),
            ...returnTargets.map((id) => ({ value: `return:${id}`, requireReason: true })),
            ...(businessReview === undefined ? [] : [{ value: "rework" }]),
          ],
        });
        if (Option.isNone(verdict)) return yield* stop("The review timed out without a verdict.");
        let decision: { choice: string; reason?: string } = verdict.value;
        let approval = `Review ${node.id} approved (attempt ${attempt}).`;
        if (businessReview !== undefined) {
          const durable = yield* businessReview.service.decision(
            businessReview.taskId,
            node.id,
            attempt,
          );
          if (Option.isNone(durable))
            return yield* stop(
              "A runtime answer cannot replace the durable business review decision.",
            );
          const record = durable.value;
          if (
            record.taskId !== businessReview.taskId ||
            record.stepId !== node.id ||
            record.attempt !== attempt ||
            record.assignedReviewerId !== review.reviewerId
          )
            return yield* stop("The durable review does not belong to this output attempt.");
          if (record.status === "invalidated") return { kind: "invalidated" };
          approval = `Review ${node.id} approved by ${record.decidedByActorId ?? record.assignedReviewerId} (attempt ${record.attempt})${record.decidedAt === undefined ? "." : ` at ${record.decidedAt}.`}`;
          decision =
            record.status === "approved"
              ? { choice: "approve" }
              : {
                  choice: `return:${record.returnToStepId}`,
                  ...(record.reason === undefined ? {} : { reason: record.reason }),
                };
        }
        if (decision.choice === "approve")
          return {
            kind: "output",
            output:
              node.dependsOn.length === 0
                ? {
                    text: `${Object.entries(input)
                      .map(([field, value]) => `${field}: ${value}`)
                      .join("\n")}\n\n${approval}`.trim(),
                    files: [],
                  }
                : output,
          };
        if (decision.choice !== "return" && !decision.choice.startsWith("return:"))
          return yield* stop("The review verdict is invalid.");
        const target =
          decision.choice === "return" ? review.stepId : decision.choice.slice("return:".length);
        if (!returnTargets.includes(target) || !decision.reason?.trim())
          return yield* stop("The review return target or reason is invalid.");
        return { kind: "return", target, reason: decision.reason };
      });
      const completed = yield* Queue.unbounded<{
        id: string;
        attempt: number;
        exit: Exit.Exit<NodeResult, WorkflowStop>;
      }>();
      const running = new Map<string, Fiber.Fiber<void>>();
      const invalidated = new Map<string, number>();
      const suspended = new Map<string, Cause.Cause<WorkflowStop>>();
      while (outputs.size < nodes.length) {
        for (const node of ordered) {
          const attempt = attempts.get(node.id) ?? 1;
          if (
            outputs.has(node.id) ||
            running.has(node.id) ||
            suspended.has(node.id) ||
            invalidated.get(node.id) === attempt ||
            !node.dependsOn.every((upstream) => outputs.has(upstream))
          )
            continue;
          const work = executeNode(node, attempt).pipe(
            Effect.onExit((exit) => Queue.offer(completed, { id: node.id, attempt, exit })),
            Effect.ignoreCause,
            Effect.asVoid,
          );
          running.set(node.id, yield* Effect.forkChild(work));
        }
        if (running.size === 0) {
          const cause = suspended.values().next().value;
          if (cause !== undefined) return yield* Effect.failCause(cause);
          return yield* stop("The review graph cannot make progress.");
        }
        const event = yield* Queue.take(completed);
        if (event.attempt !== (attempts.get(event.id) ?? 1)) continue;
        running.delete(event.id);
        if (Exit.isFailure(event.exit)) {
          if (!Cause.hasInterruptsOnly(event.exit.cause))
            return yield* Effect.failCause(event.exit.cause);
          suspended.set(event.id, event.exit.cause);
          continue;
        }
        const result = event.exit.value;
        if (result.kind === "invalidated") {
          invalidated.set(event.id, event.attempt);
          continue;
        }
        if (result.kind === "output") {
          outputs.set(event.id, result.output);
          continue;
        }
        const affected = new Set([result.target]);
        for (const node of ordered)
          if (node.dependsOn.some((upstream) => affected.has(upstream))) affected.add(node.id);
        for (const node of ordered) {
          if (node.kind !== "execution" || !affected.has(node.id) || outputs.has(node.id)) continue;
          const name = attemptName("step", node.id, attempts.get(node.id) ?? 1);
          yield* keyValues.set(`${attemptKey(name)}/invalidated`, "true");
        }
        for (const id of affected) {
          const fiber = running.get(id);
          if (fiber !== undefined) yield* Fiber.interrupt(fiber);
          running.delete(id);
        }
        for (const node of ordered) {
          if (node.kind !== "execution" || !affected.has(node.id) || outputs.has(node.id)) continue;
          const name = attemptName("step", node.id, attempts.get(node.id) ?? 1);
          const pinned = yield* keyValues.get(`${attemptKey(name)}/turn`);
          if (pinned === undefined) continue;
          const turn = yield* decodeTurn(pinned).pipe(Effect.orDie);
          yield* journaled(
            context,
            name,
            `workbench/${name}/rework/stop`,
            Schema.Void,
            agents
              .interrupt({
                threadId: turn.threadId,
                turnId: turn.turnId,
                ...(turn.environment === undefined ? {} : { environment: turn.environment }),
              })
              .pipe(Effect.andThen(agents.result(turn)), Effect.asVoid),
          ).pipe(Effect.orDie);
        }
        for (const id of affected) {
          const previous = outputs.get(id);
          feedback.set(id, {
            reason: result.reason,
            previousOutput: previous === undefined ? "" : serializeOutput(previous),
          });
          outputs.delete(id);
          suspended.delete(id);
          attempts.set(id, (attempts.get(id) ?? 1) + 1);
        }
      }
      if (businessReview !== undefined && reviewsOf(snapshot).length > 0) {
        const approvals = nodes.flatMap((node) =>
          node.kind === "review" ? [{ stepId: node.id, attempt: attempts.get(node.id) ?? 1 }] : [],
        );
        if (!(yield* businessReview.service.approvalsCurrent(businessReview.taskId, approvals)))
          return yield* stop("Required review no longer applies to the current outputs.");
      }
      const sinkIds = nodes
        .filter((node) => !nodes.some((other) => other.dependsOn.includes(node.id)))
        .map((node) => node.id);
      const { text, files } = mergeOutputs(
        snapshot.deliverableStepId === undefined ? sinkIds : [snapshot.deliverableStepId],
      );
      if (files.length > 20) return yield* stop("The formal result has too many files.");
      if (!text.trim() && files.length === 0)
        return yield* stop("The workflow produced no formal result.");
      const summary =
        text
          .trim()
          .split(/\r?\n\s*\r?\n/)[0]
          ?.trim() || files.map((file) => file.name ?? file.materialId).join(", ");
      return new ExecutorOutcome({
        summary: summary.slice(0, 2000),
        text,
        ...(files.length === 0 ? {} : { files }),
      });
    }),
  );
  return { ...definition, reviewAnswer: reviews?.reviewAnswer };
};

export const workbenchExecutor = makeWorkbenchExecutor();
