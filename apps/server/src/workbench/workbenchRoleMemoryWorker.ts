import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS, ROLE_MEMORY_ORIGIN } from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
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
} from "../../../../packages/workbench-core/src/teams/application/RoleMemoryLearning.ts";
import { outputInstructions } from "../orchestration-v2/runOutput.ts";
import { jsonSchemaOf } from "../workflows/workflow.ts";
import { AgentTurn, type WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import type { GoalProject } from "./goalProjectLocation.ts";
import type { GoalContext, GoalDatabase } from "./WorkbenchGoalStore.ts";
import type { makeRoleBinding } from "./workbenchRoleBinding.ts";
import { isSqliteBusy } from "./workbenchSqlite.ts";

const failure = (cause: unknown) => new RoleMemoryLearningError({ newTurn: false, cause });
const busyRetry = {
  while: (error: RoleMemoryLearningError) => isSqliteBusy(error.cause),
  schedule: Schedule.spaced("25 millis"),
  times: 200,
};

const turnJson = Schema.fromJsonString(AgentTurn);
const encodeTurn = Schema.encodeSync(turnJson);
const decodeTurn = Schema.decodeUnknownSync(turnJson);
const outputSchema = jsonSchemaOf(RoleMemoryOutput, true);
const reservedChars = `\n\n${outputInstructions(outputSchema)}`.length;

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
      reservedChars,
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
  return prompt;
}

export function makeRoleMemoryWorker({
  database,
  agents,
  workspaces,
  bind,
  context,
}: {
  database: GoalDatabase["Service"]["database"];
  agents: WorkflowAgents["Service"];
  workspaces: GoalProject["Service"];
  bind: Effect.Success<typeof makeRoleBinding>["resolveWorkflow"];
  context: (projectId: string) => GoalContext | undefined;
}) {
  const store = openRoleMemoryLearningStore(database);
  const repository = openOrganizationRepository(database, "workbench");
  const io = <A>(read: () => A) =>
    Effect.try({ try: read, catch: failure }).pipe(Effect.retry(busyRetry));
  const storage = <A>(read: () => Promise<A>) =>
    Effect.tryPromise({ try: read, catch: failure }).pipe(Effect.retry(busyRetry));
  const process = createRoleMemoryLearning({
    load: (id) => io(() => store.load(id)),
    base: ({ source, teamId, nodeId }) =>
      storage(() => loadLearningBase(repository, { teamId, nodeId }, source.id)),
    pin: ({ source }, revision) => io(() => store.pin(source.id, revision)),
    extract: Effect.fn("WorkbenchRoleMemory.extract")(function* (job, instructions, entries) {
      const { source, nodeId, attempt } = job;
      const launch = Effect.gen(function* () {
        const current = yield* io(() => context(source.projectId));
        const role = current?.organization.nodes.find(({ id }) => id === nodeId);
        if (!role || current?.teamId !== job.teamId) return;
        const model = yield* bind(role).pipe(Effect.mapError(failure));
        const project = yield* workspaces
          .resolve(source.projectId, current.project, "Role memory")
          .pipe(Effect.mapError(failure));
        const prompt = learningPrompt(`${instructions}\nRole: ${role.name}`, job.text, entries);
        if (prompt === null)
          return yield* failure("The recorded source exceeds the provider input limit.");
        return yield* agents
          .start({
            key: `${source.id}/memory/${attempt}`,
            origin: { runId: source.id, workflow: ROLE_MEMORY_ORIGIN, step: "role-memory" },
            title: `Role memory: ${job.roleName}`,
            prompt,
            model,
            outputSchema,
            project,
            thread: undefined,
            environment: undefined,
            launch: { runtimeMode: "approval-required" },
          })
          .pipe(
            Effect.mapError(failure),
            Effect.tap((turn) => io(() => store.pinTurn(source.id, encodeTurn(turn)))),
          );
      });
      const saved = yield* io(() => {
        const turn = store.readTurn(source.id);
        return turn ? decodeTurn(turn) : undefined;
      });
      const turn = saved ?? (yield* launch);
      if (!turn) return { operation: { kind: "skip" } };
      const result = yield* agents.result(turn).pipe(Effect.mapError(failure));
      if (result.ending === "stopped") return { operation: { kind: "skip" } };
      if (result.ending === "failed") return yield* new RoleMemoryLearningError({ newTurn: true });
      return result.output;
    }),
    apply: ({ source, teamId, nodeId, taskType }, revision, operation) =>
      storage(() =>
        applyLearnedMemory(repository, { teamId, nodeId }, revision, source, operation, taskType),
      ),
    finish: (job, error) => io(() => store.finish(job, error)),
  });
  return { process, pending: io(store.pending) };
}
