// The workbench's fixed trusted executor. Every workbench task runs as a run of this one
// workflow, at this exact version, reading a structured snapshot the dispatch transaction pinned:
// the executor never sees the business workflow's code, only validated data. A change to how
// tasks execute is a new version registered beside this one, never an edit here.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { WorkbenchTaskMaterials } from "@t3tools/contracts";

import { agent, ask } from "./workflowAgent.ts";
import { stop, workflow } from "./workflow.ts";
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

/** Fill a step brief's `{fieldId}` placeholders from the dispatch input. */
const fillBrief = (brief: string, input: DispatchInput): string =>
  brief.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (whole, id: string) => input[id] ?? whole);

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

/** One step of the task: an agent job in its own thread, once per run. */
const runStep = (
  step: SnapshotStep,
  values: DispatchInput,
  projectId: string,
  materials?: WorkbenchTaskMaterials,
) =>
  agent(`step/${step.id}`, {
    brief: fillBrief(step.brief, values),
    project: projectId,
    ...(materials === undefined ? {} : { materials }),
    model: { instanceId: step.agentInstanceId, model: step.model },
    returns: Schema.String,
  });

export const workbenchExecutor = workflow(
  EXECUTOR_NAME,
  {
    version: EXECUTOR_VERSION,
    payload: ExecutorPayload,
    returns: ExecutorOutcome,
    asks: { review: "Review" },
  },
  Effect.fn("workbenchExecutor")(function* (payload) {
    const { snapshot, input } = payload;
    const layers = layersOf(snapshot.steps);
    if (typeof layers === "string")
      return yield* stop(`The workflow snapshot is not runnable: ${layers}.`);
    // Layers run in order, so a step starts only after all of its upstream succeeded; steps of
    // one layer, whose upstreams are ready, run side by side.
    const outputs = new Map<string, string>();
    for (const layer of layers) {
      yield* Effect.forEach(
        layer,
        (stepOfLayer) => {
          // A placeholder resolves from this dispatch's input first, then from the finished
          // upstream's actual output, matching how the dispatch gate checked the briefs.
          const values = { ...input };
          for (const up of stepOfLayer.dependsOn ?? []) {
            const out = outputs.get(up);
            if (out !== undefined) values[up] = out;
          }
          return Effect.tap(
            runStep(stepOfLayer, values, snapshot.projectId, payload.materials),
            ({ value }) => Effect.sync(() => outputs.set(stepOfLayer.id, value)),
          );
        },
        // Steps of one layer are upstream-ready branches; they run side by side (story 34).
        { concurrency: "unbounded", discard: true },
      );
    }
    // The review gate, when the snapshot asks for one: a person approves or returns the output.
    if (snapshot.review !== undefined) {
      const verdict = yield* ask(`review/${snapshot.review.stepId}`, {
        title: snapshot.review.title,
        kind: "review",
        choices: [
          { value: "approve", description: "通过该产出" },
          { value: "return", description: "退回该产出", requireReason: true },
        ],
      });
      if (Option.isNone(verdict) || verdict.value.choice === "return") {
        return yield* stop(
          Option.isNone(verdict)
            ? "The review timed out without a verdict."
            : `The review returned the output${verdict.value.reason === undefined ? "" : `: ${verdict.value.reason}`}`,
        );
      }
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
      .map((step) => outputs.get(step.id) ?? "")
      .join("\n\n");
    return new ExecutorOutcome({ summary: snapshot.workflowVersionId, text });
  }),
);
