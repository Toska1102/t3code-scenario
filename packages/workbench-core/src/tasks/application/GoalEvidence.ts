import * as Effect from "effect/Effect";
import {
  locateGoalBlocks,
  locateUniqueQuote,
  splitLegacyGoalBody,
} from "../domain/GoalEvidence.ts";
import type { WorkbenchTaskReviewState } from "../workbenchReview.ts";

type Range = { readonly start: number; readonly end: number };
type GoalEvidenceReference = Range & {
  readonly projectId: string;
  readonly taskId: string;
  readonly stepId: string;
  readonly attempt: number;
  readonly materialId?: string | undefined;
  readonly blockId?: string | undefined;
  readonly sourceRevision?: number | undefined;
  readonly version?: 2 | undefined;
  readonly digest: string;
};
type Stance = "supports" | "opposes";
type Block = { readonly id: string; readonly markdown: string };
type Delivery = { readonly text: string } | { readonly blocks: readonly Block[] };
type Claim = { readonly stance: Stance } & (
  | { readonly kind: "own-output"; readonly quote: string }
  | { readonly kind: "paragraph"; readonly blockId: string }
  | { readonly kind: "material"; readonly materialId: string; readonly quote: string }
  | { readonly kind: "dependency"; readonly reference: GoalEvidenceReference }
);
type Handoff<Entry> = {
  readonly conclusions: readonly string[];
  readonly measurements: readonly string[];
  readonly unresolved: readonly string[];
  readonly evidence: readonly Entry[];
};
type RegisteredHandoff = Handoff<{
  readonly stance: Stance;
  readonly quote: string;
  readonly reference: GoalEvidenceReference;
}> & {
  readonly question: string;
  readonly version?: 2 | undefined;
  readonly recoveredFromAttempt?: number | undefined;
};
type DeliverySource = {
  readonly output?: string | undefined;
  readonly blocks?: readonly Block[] | undefined;
  readonly handoff?: RegisteredHandoff | undefined;
};
type Step = DeliverySource & {
  readonly id: string;
  readonly attempt: number;
  readonly status: string;
  readonly dependsOn: readonly string[];
  readonly expectedOutput: string;
};
interface EvidenceTask {
  readonly projectId: string;
  readonly taskId: string;
  readonly actor: string;
  readonly revision: number;
  readonly materialIds?: readonly string[] | undefined;
  readonly steps: readonly Step[];
}

const excerptLimit = 2_000;
const excerptEnd = (reference: GoalEvidenceReference) =>
  reference.blockId === undefined
    ? reference.end
    : Math.min(reference.end, reference.start + excerptLimit);
const current = (step: Step, reviewed: WorkbenchTaskReviewState | undefined) =>
  step.status === "succeeded" &&
  Boolean(step.output) &&
  reviewed?.stepRuns[step.id]?.attempt === step.attempt &&
  reviewed.stepRuns[step.id]?.status === "succeeded";

export function recoverGoalEvidence(delivery: Delivery, handoff: Handoff<Claim>, attempt: number) {
  const blocks = "blocks" in delivery ? delivery.blocks : splitLegacyGoalBody(delivery.text);
  return { attempt, blocks, handoff };
}

export function createGoalEvidence<Error>(ports: {
  readonly material: (
    task: EvidenceTask,
    id: string,
  ) => Effect.Effect<{ text: string; digest: string }, Error>;
  readonly sameReference: (left: GoalEvidenceReference, right: GoalEvidenceReference) => boolean;
  readonly validReference: (reference: GoalEvidenceReference) => boolean;
  readonly digest: (text: string) => string;
  readonly invalid: (reason?: string, cause?: Error) => Error;
}) {
  const { digest, invalid, material, sameReference, validReference } = ports;
  const excerpt = Effect.fn("WorkbenchGoals.evidenceExcerpt")(function* (
    task: EvidenceTask,
    reference: GoalEvidenceReference,
    step: DeliverySource,
    range: Range = {
      start: reference.start,
      end: excerptEnd(reference),
    },
    registeredQuote?: string,
  ) {
    const length = range.end - range.start;
    if (
      !validReference(reference) ||
      !Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) ||
      range.start < 0 ||
      length <= 0 ||
      length > excerptLimit ||
      reference.projectId !== task.projectId ||
      reference.taskId !== task.taskId ||
      step.output === undefined
    )
      return yield* Effect.fail(invalid());
    let source: { text: string; digest: string };
    if (reference.blockId !== undefined) {
      const delivery = locateGoalBlocks(step.blocks ?? []);
      const block = delivery.locations.find(({ id }) => id === reference.blockId);
      if (!block || block.start !== reference.start || block.end !== reference.end)
        return yield* Effect.fail(invalid());
      source = { text: delivery.text, digest: digest(block.markdown) };
    } else {
      source =
        reference.materialId === undefined
          ? { text: step.output, digest: digest(step.output) }
          : yield* material(task, reference.materialId);
    }
    if (
      reference.digest !== source.digest ||
      reference.end > source.text.length ||
      range.end > source.text.length ||
      (registeredQuote !== undefined &&
        source.text.slice(reference.start, excerptEnd(reference)) !== registeredQuote)
    )
      return yield* Effect.fail(invalid());
    return {
      reference,
      range,
      text: source.text.slice(range.start, range.end),
      omittedBefore: range.start > 0,
      omittedAfter: range.end < source.text.length,
    };
  });

  const resolve = Effect.fn("WorkbenchGoals.resolveEvidence")(function* (
    task: EvidenceTask,
    reviewed: WorkbenchTaskReviewState | undefined,
    reference: GoalEvidenceReference,
    range?: Range,
  ) {
    const step = task.steps.find((item) => item.id === reference.stepId);
    if (
      !step ||
      step.attempt !== reference.attempt ||
      !current(step, reviewed) ||
      (reference.version === 2 && reference.sourceRevision !== task.revision)
    )
      return yield* Effect.fail(invalid());
    return yield* excerpt(task, reference, step, range);
  });

  const readHistorical = Effect.fn("WorkbenchGoals.readHistoricalEvidence")(function* (
    task: EvidenceTask,
    reference: GoalEvidenceReference,
    selected: DeliverySource | undefined,
    source: DeliverySource | undefined,
    range?: Range,
  ) {
    const registered = selected?.handoff?.evidence.find((entry) =>
      sameReference(entry.reference, reference),
    );
    if (
      !registered ||
      !source?.handoff?.evidence.some((entry) => sameReference(entry.reference, reference)) ||
      (range && (range.start < reference.start || range.end > reference.end))
    )
      return yield* Effect.fail(invalid());
    return yield* excerpt(task, reference, source, range, registered.quote);
  });

  const read = Effect.fn("WorkbenchGoals.readRegisteredEvidence")(function* (
    task: EvidenceTask,
    reviewed: WorkbenchTaskReviewState | undefined,
    reference: GoalEvidenceReference,
    range?: Range,
  ) {
    const registered = task.steps.some(
      (step) =>
        current(step, reviewed) &&
        step.handoff?.evidence.some((entry) => sameReference(entry.reference, reference)),
    );
    if (!registered) return yield* Effect.fail(invalid());
    return yield* resolve(task, reviewed, reference, range);
  });

  const bind = Effect.fn("WorkbenchGoals.bindEvidence")(function* (
    task: EvidenceTask,
    reviewed: WorkbenchTaskReviewState | undefined,
    step: Step,
    result: Delivery,
    handoff: Handoff<Claim>,
    recovery?: ReturnType<typeof recoverGoalEvidence>,
  ) {
    const { evidence: claims, ...summary } = handoff;
    if (![...summary.conclusions, ...summary.unresolved].some((note) => note.trim()))
      return yield* Effect.fail(
        invalid("The handoff needs a conclusion or an unresolved question."),
      );
    const blocks = "blocks" in result ? result.blocks : undefined;
    const delivery = blocks && locateGoalBlocks(blocks);
    const text = "text" in result ? result.text : delivery!.text;
    if (recovery) {
      if (
        !blocks ||
        blocks.length !== recovery.blocks.length ||
        blocks.some(
          (block, index) =>
            block.id !== recovery.blocks[index]?.id ||
            block.markdown !== recovery.blocks[index]?.markdown,
        )
      )
        return yield* Effect.fail(
          invalid(
            "Recovery must use the saved paragraphs unchanged. Ask for the source if a citation cannot be rebound.",
          ),
        );
      const missing = recovery.handoff.evidence.flatMap((claim, index) =>
        claims[index]?.stance === claim.stance
          ? []
          : [`Evidence item ${index + 1} needs a replacement citation with the same stance.`],
      );
      if (missing.length) return yield* Effect.fail(invalid(missing.join("\n")));
    }
    const unmatched = claims.flatMap((claim, index) =>
      claim.kind === "own-output" && !locateUniqueQuote(text, claim.quote)
        ? [`Evidence item ${index + 1} has no unique exact match in the saved output.`]
        : [],
    );
    if (unmatched.length)
      return yield* Effect.fail(
        invalid(`${unmatched.join("\n")} Supply the missing source or correct the citations.`),
      );
    if (delivery && text.length > 100_000)
      return yield* Effect.fail(invalid("The step deliverable exceeds 100,000 characters."));
    const revision = blocks ? { version: 2 as const, sourceRevision: task.revision } : {};
    const bound = yield* Effect.forEach(claims, (claim, index) =>
      Effect.gen(function* () {
        const item = (reason: string, cause?: Error) =>
          invalid(`Evidence item ${index + 1} ${reason}`, cause);
        if (claim.kind === "dependency") {
          if (!step.dependsOn.includes(claim.reference.stepId))
            return yield* Effect.fail(item("must cite a direct dependency."));
          const found = yield* read(task, reviewed, claim.reference).pipe(
            Effect.mapError((cause) =>
              item("does not cite current registered dependency evidence.", cause),
            ),
          );
          return { stance: claim.stance, quote: found.text, reference: found.reference };
        }
        const identity = {
          projectId: task.projectId,
          taskId: task.taskId,
          stepId: step.id,
          attempt: step.attempt,
        };
        if (claim.kind === "paragraph") {
          const matches = delivery?.locations.filter(({ id }) => id === claim.blockId);
          if (matches?.length !== 1)
            return yield* Effect.fail(
              item(
                matches?.length
                  ? "references a duplicate paragraph ID."
                  : "references a missing paragraph ID.",
              ),
            );
          const { start, end, markdown } = matches[0]!;
          return {
            stance: claim.stance,
            quote: markdown.slice(0, excerptLimit),
            reference: {
              ...identity,
              ...revision,
              blockId: claim.blockId,
              digest: digest(markdown),
              start,
              end,
            },
          };
        }
        const source =
          claim.kind === "material"
            ? yield* material(task, claim.materialId).pipe(
                Effect.mapError((cause) => item("references unavailable material.", cause)),
              )
            : { text, digest: digest(text) };
        const location = locateUniqueQuote(source.text, claim.quote);
        if (!location)
          return yield* Effect.fail(
            item(
              "has no unique exact match in its source. Supply the missing source or correct the citation.",
            ),
          );
        return {
          stance: claim.stance,
          quote: claim.quote,
          reference: {
            ...identity,
            ...revision,
            ...location,
            digest: source.digest,
            ...(claim.kind === "material" ? { materialId: claim.materialId } : {}),
          },
        };
      }),
    );
    if (blocks && new Set(blocks.map(({ id }) => id)).size !== blocks.length)
      return yield* Effect.fail(invalid("The deliverable contains duplicate paragraph IDs."));
    const registeredHandoff = {
      question: step.expectedOutput,
      ...(blocks && { version: 2 as const }),
      ...(recovery && { recoveredFromAttempt: recovery.attempt }),
      ...summary,
      evidence: bound,
    } satisfies RegisteredHandoff;
    return { text, blocks, handoff: registeredHandoff };
  });

  const verify = Effect.fn("WorkbenchGoals.verifyEvidence")(function* (
    task: EvidenceTask,
    reviewed: WorkbenchTaskReviewState | undefined,
    steps: readonly Step[],
  ) {
    for (const step of steps) {
      for (const { reference, quote } of step.handoff?.evidence ?? []) {
        if (reference.stepId !== step.id && !step.dependsOn.includes(reference.stepId))
          return yield* Effect.fail(invalid());
        const evidence = yield* resolve(task, reviewed, reference);
        if (evidence.text !== quote) return yield* Effect.fail(invalid());
      }
    }
  });
  return { read, readHistorical, bind, verify };
}
