import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  WorkbenchGoalEvidenceReference,
  type WorkbenchGoalEvidenceRequest,
  type WorkbenchGoalHandoff,
  type WorkbenchGoalLeafResult,
} from "@t3tools/contracts";
import type { WorkbenchTaskReviewState } from "../../../../packages/workbench-core/src/tasks/workbenchReview.ts";
import type { WorkbenchFiles } from "./files/WorkbenchFiles.ts";
import { GoalError, goalKey, type GoalState } from "./WorkbenchGoalStore.ts";

const sameReference = Schema.toEquivalence(WorkbenchGoalEvidenceReference);
const validReference = Schema.is(WorkbenchGoalEvidenceReference);
type Step = GoalState["steps"][number];

export const invalidEvidence = () =>
  new GoalError({
    status: 422,
    code: "invalid_evidence",
    message:
      "Required evidence is missing, expired, or does not match its source. Check the current attempt and evidence location before retrying.",
  });

const current = (step: Step, reviewed: WorkbenchTaskReviewState | undefined) =>
  step.status === "succeeded" &&
  Boolean(step.output) &&
  reviewed?.stepRuns[step.id]?.attempt === step.attempt &&
  reviewed.stepRuns[step.id]?.status === "succeeded";

function uniqueQuote(text: string, quote: string) {
  const start = text.indexOf(quote);
  if (!quote.trim() || start < 0 || text.indexOf(quote, start + 1) !== -1) throw invalidEvidence();
  return { start, end: start + quote.length };
}

export function makeGoalEvidence(files: WorkbenchFiles["Service"]) {
  const material = Effect.fn("WorkbenchGoals.readEvidenceMaterial")(function* (
    task: GoalState,
    materialId: string,
  ) {
    if (!task.materialIds?.includes(materialId)) return yield* invalidEvidence();
    const file = yield* files
      .read({
        projectId: task.projectId,
        taskId: task.taskId,
        actor: { kind: "workbench-admin", userId: task.actor },
        materialId,
        requireActive: true,
      })
      .pipe(Effect.mapError(invalidEvidence));
    return yield* Effect.try({
      try: () => ({
        digest: file.digest,
        text: new TextDecoder("utf-8", { fatal: true }).decode(file.bytes),
      }),
      catch: invalidEvidence,
    });
  });

  const resolve = Effect.fn("WorkbenchGoals.resolveEvidence")(function* (
    task: GoalState,
    reviewed: WorkbenchTaskReviewState | undefined,
    reference: WorkbenchGoalEvidenceReference,
    range = { start: reference.start, end: reference.end },
  ) {
    const length = range.end - range.start;
    const step = task.steps.find((item) => item.id === reference.stepId);
    if (
      !validReference(reference) ||
      !Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) ||
      range.start < 0 ||
      length <= 0 ||
      length > 2_000 ||
      reference.projectId !== task.projectId ||
      reference.taskId !== task.taskId ||
      !step ||
      step.attempt !== reference.attempt ||
      !current(step, reviewed)
    )
      return yield* invalidEvidence();
    const source =
      reference.materialId === undefined
        ? { text: step.output!, digest: goalKey(step.output) }
        : yield* material(task, reference.materialId);
    if (
      reference.digest !== source.digest ||
      reference.end > source.text.length ||
      range.end > source.text.length
    )
      return yield* invalidEvidence();
    return {
      reference,
      range,
      text: source.text.slice(range.start, range.end),
      omittedBefore: range.start > 0,
      omittedAfter: range.end < source.text.length,
    };
  });

  const read = Effect.fn("WorkbenchGoals.readRegisteredEvidence")(function* (
    task: GoalState,
    reviewed: WorkbenchTaskReviewState | undefined,
    reference: WorkbenchGoalEvidenceReference,
    range?: WorkbenchGoalEvidenceRequest["range"],
  ) {
    const registered = task.steps.some(
      (step) =>
        current(step, reviewed) &&
        step.handoff?.evidence.some((entry) => sameReference(entry.reference, reference)),
    );
    if (!registered) return yield* invalidEvidence();
    return yield* resolve(task, reviewed, reference, range);
  });

  const bind = Effect.fn("WorkbenchGoals.bindEvidence")(function* (
    task: GoalState,
    reviewed: WorkbenchTaskReviewState | undefined,
    step: Step,
    result: typeof WorkbenchGoalLeafResult.Type,
  ) {
    if (!result.handoff || result.needsInput) return;
    const { evidence: claims, ...summary } = result.handoff;
    if (![...summary.conclusions, ...summary.unresolved].some((note) => note.trim()))
      return yield* invalidEvidence();
    const evidence = yield* Effect.forEach(claims, (claim) =>
      Effect.gen(function* () {
        if (claim.kind === "dependency") {
          if (!step.dependsOn.includes(claim.reference.stepId)) return yield* invalidEvidence();
          const found = yield* read(task, reviewed, claim.reference);
          return { stance: claim.stance, quote: found.text, reference: found.reference };
        }
        const source =
          claim.kind === "material"
            ? yield* material(task, claim.materialId)
            : { text: result.text, digest: goalKey(result.text) };
        const location = yield* Effect.try({
          try: () => uniqueQuote(source.text, claim.quote),
          catch: invalidEvidence,
        });
        return {
          stance: claim.stance,
          quote: claim.quote,
          reference: {
            projectId: task.projectId,
            taskId: task.taskId,
            stepId: step.id,
            attempt: step.attempt,
            digest: source.digest,
            ...location,
            ...(claim.kind === "material" ? { materialId: claim.materialId } : {}),
          },
        };
      }),
    );
    return { question: step.expectedOutput, ...summary, evidence } satisfies WorkbenchGoalHandoff;
  });

  const verify = Effect.fn("WorkbenchGoals.verifyEvidence")(function* (
    task: GoalState,
    reviewed: WorkbenchTaskReviewState | undefined,
    steps: readonly Step[],
  ) {
    for (const step of steps) {
      for (const { reference, quote } of step.handoff?.evidence ?? []) {
        if (reference.stepId !== step.id && !step.dependsOn.includes(reference.stepId))
          return yield* invalidEvidence();
        const evidence = yield* resolve(task, reviewed, reference);
        if (evidence.text !== quote) return yield* invalidEvidence();
      }
    }
  });
  return { read, bind, verify };
}
