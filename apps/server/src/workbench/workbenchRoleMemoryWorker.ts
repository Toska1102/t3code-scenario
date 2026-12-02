import {
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderInstanceId,
  type WorkbenchGoalHandoff,
} from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { openOrganizationRepository } from "../../../../packages/workbench-adapters/src/sqlite/organizationRepository.ts";
import { openRoleMemoryLearningStore } from "../../../../packages/workbench-adapters/src/sqlite/roleMemoryLearningStore.ts";
import { assembleContext } from "../../../../packages/workbench-core/src/tasks/application/ContextBudget.ts";
import { outputRanges } from "../../../../packages/workbench-core/src/tasks/application/DeliveryContext.ts";
import {
  applyLearnedMemory,
  loadLearningBase,
} from "../../../../packages/workbench-core/src/teams/application/RoleMemory.ts";
import {
  createRoleMemoryLearning,
  RoleMemoryLearningError,
  RoleMemoryOutput,
  type RoleMemoryLearningJob,
} from "../../../../packages/workbench-core/src/teams/application/RoleMemoryLearning.ts";
import type { OrgNode } from "../../../../packages/workbench-core/src/teams/organization/Organization.ts";
import { outputInstructions } from "../orchestration-v2/runOutput.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { jsonSchemaOf } from "../workflows/workflow.ts";
import type { AgentModel } from "../workflows/WorkflowAgents.ts";
import * as GoalStore from "./WorkbenchGoalStore.ts";
import { isSqliteBusy } from "./workbenchSqlite.ts";

const failure =
  (stage: RoleMemoryLearningError["stage"], source?: { id: string; taskId?: string }) =>
  (cause?: unknown) =>
    new RoleMemoryLearningError({
      stage,
      ...(source && { eventId: source.id }),
      ...(source?.taskId !== undefined && { taskId: source.taskId }),
      ...(cause !== undefined && { cause }),
    });
const busyRetry = {
  while: (error: RoleMemoryLearningError) => isSqliteBusy(error.cause),
  schedule: Schedule.spaced("25 millis"),
  times: 200,
};

const extractionJson = Schema.fromJsonString(Schema.Struct({ output: RoleMemoryOutput }));
const encodeExtraction = Schema.encodeSync(extractionJson);
const decodeExtraction = Schema.decodeUnknownOption(extractionJson);
const format = `\n\n${outputInstructions(jsonSchemaOf(RoleMemoryOutput, true), "reply")}`;

function learningSource(job: RoleMemoryLearningJob) {
  if (job.source.kind === "feedback") return job.text;
  const { taskType, attempt, reviewFeedback, outcome } = JSON.parse(job.text) as {
    taskType?: string;
    attempt: number;
    reviewFeedback?: readonly { attempt?: number; reason?: string }[];
    outcome?: string | Pick<WorkbenchGoalHandoff, "conclusions" | "unresolved">;
  };
  const summary = typeof outcome === "object" ? outcome : undefined;
  return JSON.stringify({
    taskType,
    attempt,
    reviewFeedback: reviewFeedback?.map(({ attempt, reason }) => ({ attempt, reason })),
    conclusions: summary?.conclusions,
    unresolved: summary?.unresolved,
  });
}

function learningPrompt(
  instructions: string,
  text: string,
  entries: readonly { id: string; content: string }[],
) {
  const source = (body: string) => `${instructions}\n\nRecorded source:\n${JSON.stringify(body)}`;
  const remaining = (text: string) =>
    assembleContext({
      sections: [{ source: "role_memory_learning", text }],
      omitted: [],
      limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
      reservedChars: format.length,
      expand: (text) => projectComposerContextForProvider({ text, records: [] }),
    }).budget.remainingChars;
  let prompt = source(text);
  if (remaining(prompt) < 0) {
    // A JSON-escaped UTF-16 code unit can take up to six characters.
    const maxChars = Math.floor(remaining(source("")) / 6);
    if (maxChars <= 0) return null;
    const range = outputRanges(text, maxChars).next().value;
    if (!range) return null;
    prompt = source(text.slice(range.start, range.end));
    if (remaining(prompt) < 0) return null;
  }
  for (const entry of entries) {
    const extended = `${prompt}\nExisting role memory entry: ${JSON.stringify(entry)}`;
    if (remaining(extended) >= 0) prompt = extended;
  }
  return prompt + format;
}

export const makeRoleMemoryWorker = Effect.fn("WorkbenchRoleMemory.make")(function* ({
  bind,
  context,
}: {
  bind: (role: OrgNode) => Effect.Effect<AgentModel, GoalStore.GoalError>;
  context: (projectId: string) => GoalStore.GoalContext | undefined;
}) {
  const { database } = yield* GoalStore.GoalDatabase;
  const providers = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const fs = yield* FileSystem.FileSystem;
  const store = openRoleMemoryLearningStore(database);
  const repository = openOrganizationRepository(database, "workbench");
  const io = <A>(
    stage: RoleMemoryLearningError["stage"],
    read: () => A,
    source?: Parameters<typeof failure>[1],
  ) => Effect.try({ try: read, catch: failure(stage, source) }).pipe(Effect.retry(busyRetry));
  const storage = <A>(
    stage: "base" | "apply",
    source: RoleMemoryLearningJob["source"],
    read: () => Promise<A>,
  ) =>
    Effect.tryPromise({ try: read, catch: failure(stage, source) }).pipe(Effect.retry(busyRetry));
  const process = createRoleMemoryLearning({
    load: (id) => io("load", () => store.load(id), { id }),
    base: ({ source, teamId, nodeId }) =>
      storage("base", source, () => loadLearningBase(repository, { teamId, nodeId }, source.id)),
    pin: ({ source }, revision) => io("pin", () => store.pin(source.id, revision), source),
    extract: Effect.fn("WorkbenchRoleMemory.extract")(function* (job, instructions, entries) {
      const { source, nodeId } = job;
      const saved = yield* io(
        "read-extraction",
        () => decodeExtraction(store.readExtraction(source.id)),
        source,
      );
      if (Option.isSome(saved)) return saved.value.output;
      const current = yield* io("context", () => context(source.projectId), source);
      const role = current?.organization.nodes.find(({ id }) => id === nodeId);
      if (!role || current?.teamId !== job.teamId) return { operation: { kind: "skip" } } as const;
      const model = yield* bind(role).pipe(Effect.mapError(failure("bind", source)));
      const instanceId = ProviderInstanceId.make(model.instanceId);
      const instance = yield* providers.getInstance(instanceId);
      if (
        !instance?.textGeneration.generateRoleMemory ||
        role.tokenLimit !== null ||
        (role.tools !== null && !instance.textGeneration.supportsToolFreeProjectQuestions)
      )
        return yield* failure("provider-capability", source)();
      const { generateRoleMemory: generate } = instance.textGeneration;
      const snapshot = yield* instance.snapshot.getSnapshot;
      if (
        snapshot.models.find((candidate) => candidate.slug === model.model)
          ?.supportsTextGeneration === false
      )
        return yield* failure("provider-capability", source)();
      const text = yield* io("read-source", () => learningSource(job), source);
      const prompt = learningPrompt(instructions, text, entries);
      if (prompt === null) return yield* failure("input-limit", source)();
      const output = yield* Effect.gen(function* () {
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "workbench-memory-" });
        return yield* generate({
          cwd,
          prompt,
          modelSelection: { instanceId, model: model.model },
          outputSchema: RoleMemoryOutput,
        });
      }).pipe(Effect.scoped, Effect.mapError(failure("extract", source)));
      yield* io(
        "pin-extraction",
        () => store.pinExtraction(source.id, encodeExtraction({ output })),
        source,
      );
      return output;
    }),
    apply: ({ source, teamId, nodeId, taskType }, revision, operation) =>
      storage("apply", source, () =>
        applyLearnedMemory(repository, { teamId, nodeId }, revision, source, operation, taskType),
      ),
    finish: (job, settlement) => io("finish", () => store.finish(job, settlement), job.source),
  });
  return { process, pending: io("pending", store.pending) };
});
