// Agent steps as threads: a step's turn is an ordinary thread turn that was asked for a result.
import {
  CommandId,
  GOAL_EXECUTOR_NAME,
  latestProviderTurnForAttempt,
  MANUAL_ROOT_CONVERSATION_ORIGIN,
  MessageId,
  type ModelSelection,
  type OrchestrationV2ProviderTurn,
  ProjectId,
  ProviderInstanceId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import { subagentResultForRun } from "@t3tools/provider-core/server/subagentProjection";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { ProviderMcpEnabled } from "../orchestration-v2/ProviderSessionManager.ts";
import { checkOutput } from "../orchestration-v2/runOutput.ts";

import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as WorkbenchThreadInput from "../orchestration-v2/WorkbenchThreadInput.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as WorkflowAgentLinks from "./WorkflowAgentLinks.ts";
import * as WorkbenchFiles from "../workbench/files/WorkbenchFiles.ts";
import * as WorkflowProviderChecks from "./WorkflowProviderChecks.ts";
import {
  type AgentResult,
  isProjectPath,
  launchOnContinue,
  WorkflowAgentError,
  WorkflowAgents,
} from "./WorkflowAgents.ts";
import { noteReference } from "./runReferences.ts";
import { type IssueAddress, linkedPullRequestReferences, WorkflowForge } from "./WorkflowForge.ts";

// A turn can run for hours. Each look is bounded so a wait that lost its event is asked again.
const WAIT_SLICE = Duration.minutes(10);
// An interrupt request is not proof the provider ended; the run must reach a terminal status.
const STOP_SETTLE_TIMEOUT_MS = 60_000;
const encodeTextOutput = Schema.encodeSync(Schema.fromJsonString(Schema.String));

const failed = (reason: string) => (cause: unknown) =>
  new WorkflowAgentError({
    reason: `${reason}: ${cause instanceof Error ? cause.message : String(cause)}`,
  });

const providerStartedAtForRun = (
  run: { readonly rootNodeId: string | null; readonly activeAttemptId: string | null },
  turns: readonly OrchestrationV2ProviderTurn[],
) =>
  run.activeAttemptId === null
    ? undefined
    : (turns.find(
        (turn) =>
          turn.runAttemptId === run.activeAttemptId &&
          turn.nodeId === run.rootNodeId &&
          turn.startedAt !== null,
      )?.startedAt ?? undefined);

const usageForTurn = (
  run: { readonly rootNodeId: string | null; readonly activeAttemptId: string | null },
  turns: readonly OrchestrationV2ProviderTurn[],
): NonNullable<AgentResult["usage"]> => {
  const turn =
    run.activeAttemptId === null
      ? undefined
      : turns.findLast(
          (turn) => turn.runAttemptId === run.activeAttemptId && turn.nodeId === run.rootNodeId,
        );
  const usage = turn?.turnTokenUsage;
  if (usage?.usageStatus === "unavailable" || usage?.localCommand) return { kind: "unknown" };
  const counters = usage ?? turn?.tokenUsage;
  if (counters?.inputTokens === undefined && counters?.outputTokens === undefined)
    return { kind: "unknown" };
  return {
    kind: usage?.usageStatus === "complete" ? "reported" : "partial",
    ...(counters.inputTokens === undefined ? {} : { inputTokens: counters.inputTokens }),
    ...(counters.outputTokens === undefined ? {} : { outputTokens: counters.outputTokens }),
  };
};

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const providerMcpEnabled = yield* ProviderMcpEnabled;
  const settings = yield* ServerSettings.ServerSettingsService;
  const digest = yield* Digest.Digest;
  const linked = yield* WorkflowAgentLinks.make;
  const checks = yield* WorkflowProviderChecks.make;
  const forge = yield* WorkflowForge;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;
  const files = yield* Effect.serviceOption(WorkbenchFiles.WorkbenchFiles);
  // A tracker that is down must not cost the step its agent.
  const showIssue = (issue: IssueAddress | undefined, threadId: string) =>
    issue === undefined
      ? Effect.void
      : forge.issues.read(issue).pipe(
          Effect.flatMap((detail) =>
            threadIssues.link({
              threadId: ThreadId.make(threadId),
              ref: {
                projectId: detail.projectId,
                tracker: detail.tracker,
                host: detail.host,
                scope: detail.scope,
                key: detail.key,
              },
              url: detail.url,
              displayKey: detail.displayKey,
              title: detail.title,
              source: "agent",
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Could not link a workflow agent's thread to its issue", {
              threadId,
              reason: error.message,
            }),
          ),
        );
  // What the agent opened or linked while it worked is part of what its step touched.
  const noteLinked = (threadId: ThreadId, sinceMillis: number | undefined) =>
    threads.getThreadShell(threadId).pipe(
      Effect.flatMap((shell) =>
        shell === null
          ? Effect.void
          : Effect.forEach(linkedPullRequestReferences(shell, sinceMillis), noteReference, {
              discard: true,
            }),
      ),
      Effect.ignore,
    );
  const here = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  /** The linked environment a step names, or nothing when it names this one. */
  const elsewhere = (environment: string | undefined) =>
    environment === here ? undefined : environment;

  // Thread, message and command ids all derive from the step's key, so a start that is asked for
  // again after a crash finds the turn it already started.
  const idOf = Effect.fn("WorkflowAgentThreads.idOf")(function* (key: string) {
    const hash = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(key))
      .pipe(Effect.mapError(failed("Could not derive the turn's id")));
    return `workflow:${Hex.encode(hash)}`;
  });

  const projectDefaults = Effect.fn("WorkflowAgentThreads.projectDefaults")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(failed("Could not read the project")));
    if (Option.isNone(project)) {
      return yield* new WorkflowAgentError({ reason: `Project ${projectId} was not found.` });
    }
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(failed("Could not read settings")),
    );
    return resolveProjectSettings(current, projectId, project.value).settings;
  });

  const projectIdOf = Effect.fn("WorkflowAgentThreads.projectIdOf")(function* (project: string) {
    if (!isProjectPath(project)) return ProjectId.make(project);
    const found = yield* projects
      .getByWorkspaceRoot(project)
      .pipe(Effect.mapError(failed("Could not read the project")));
    if (Option.isNone(found)) {
      return yield* new WorkflowAgentError({
        reason: `No project is registered at ${project}.`,
      });
    }
    return found.value.id;
  });

  const agents = WorkflowAgents.of({
    start: Effect.fn("WorkflowAgentThreads.start")(function* (input) {
      const id = yield* idOf(input.key);
      const environment = elsewhere(input.environment);
      if (
        environment !== undefined &&
        input.materials !== undefined &&
        input.materials.materialIds.length > 0
      )
        return yield* new WorkflowAgentError({
          reason:
            "Workbench materials must be staged in the target environment before running remotely.",
        });
      if (environment !== undefined) return yield* linked.start(input, environment, id, here);
      const commandId = CommandId.make(id);
      const messageId = MessageId.make(id);
      const outputSchema =
        input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema };
      const attachmentsFor = Effect.fn("WorkflowAgentThreads.attachmentsFor")(function* (
        threadId: string,
      ) {
        if (input.materials === undefined || input.materials.materialIds.length === 0) return [];
        if (Option.isNone(files))
          return yield* new WorkflowAgentError({
            reason: "Workbench file storage is unavailable.",
          });
        return yield* files.value
          .handoff({
            ...input.materials,
            threadId,
            actor: { kind: "workbench-admin", userId: input.materials.ownerId },
          })
          .pipe(Effect.mapError(failed("Could not hand off workbench attachments")));
      });

      if (input.thread !== undefined) {
        if (input.launch !== undefined) return yield* launchOnContinue;
        const threadId = ThreadId.make(input.thread);
        const shell = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError(failed("Could not read the thread to continue")));
        if (shell === null || shell.deletedAt !== null) {
          return yield* new WorkflowAgentError({
            code: "session_unavailable",
            reason: "The previous conversation thread is unavailable.",
          });
        }
        if (WorkbenchThreadInput.isWorkbenchThread(shell)) {
          const origin = shell.workflowRun;
          const sameTrustedConversation =
            origin?.workflow === input.origin.workflow &&
            ((WorkbenchThreadInput.isManualRootThread(shell) &&
              origin.runId === input.origin.runId &&
              origin.step === input.origin.step) ||
              (origin.workflow === GOAL_EXECUTOR_NAME && input.key.startsWith("workbench-goal/")));
          if (!sameTrustedConversation)
            return yield* new WorkflowAgentError({ reason: WorkbenchThreadInput.refusalMessage });
        } else if (input.origin.workflow === MANUAL_ROOT_CONVERSATION_ORIGIN) {
          return yield* new WorkflowAgentError({ reason: WorkbenchThreadInput.refusalMessage });
        }
        if (
          input.model &&
          (shell.modelSelection.instanceId !== input.model.instanceId ||
            shell.modelSelection.model !== input.model.model)
        ) {
          return yield* new WorkflowAgentError({
            code: "session_unavailable",
            reason:
              "The existing thread uses a different provider or model than the current binding.",
          });
        }
        const sent = yield* threads
          .sendToThread({
            projectId: shell.projectId,
            commandId,
            threadId,
            messageId,
            text: input.prompt,
            attachments: yield* attachmentsFor(threadId),
            mode: "queue",
            ...(input.freshContext && { freshContext: true }),
            ...outputSchema,
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "ThreadManagementThreadNotFoundError" ||
              error._tag === "ThreadManagementThreadArchivedError"
                ? new WorkflowAgentError({
                    code: "session_unavailable",
                    reason: error.message,
                    cause: error,
                  })
                : failed("Could not send to the thread")(error),
            ),
          );
        yield* showIssue(input.issue, threadId);
        return { threadId, turnId: sent.run.id };
      }

      if (input.project === undefined) {
        return yield* new WorkflowAgentError({
          reason: "An agent step needs a `project` to start in, or a `thread` to continue.",
        });
      }
      const projectId = yield* projectIdOf(input.project);
      const defaults = yield* projectDefaults(projectId);
      const modelSelection: ModelSelection | undefined =
        input.model === undefined
          ? (resolveNewThreadModelSelection({
              defaultSelection: defaults.defaultModelSelection,
              fallbackSelection: defaults.fallbackModelSelection,
              providers: yield* providers.getProviders,
              settings: defaults,
              projectId,
              now: DateTime.toEpochMillis(yield* DateTime.now),
            }).selection ?? undefined)
          : {
              instanceId: ProviderInstanceId.make(input.model.instanceId),
              model: input.model.model,
              ...(input.model.options === undefined ? {} : { options: input.model.options }),
            };
      if (modelSelection === undefined) {
        return yield* new WorkflowAgentError({
          reason: `Project ${input.project} has no default model. Give the agent step a \`model\`.`,
        });
      }
      const launched = yield* launches
        .launch({
          commandId,
          threadId: ThreadId.make(id),
          projectId,
          title: input.title,
          modelSelection,
          runtimeMode: input.launch?.runtimeMode ?? defaults.defaultRuntimeMode,
          interactionMode: input.launch?.interactionMode ?? "default",
          workspaceStrategy: input.launch?.workspace ?? { type: "root" },
          initialMessage: {
            messageId,
            text: input.prompt,
            attachments: yield* attachmentsFor(id),
            ...outputSchema,
          },
          createdBy: "system",
          creationSource: "server",
          workflowRun: { environmentId: here, ...input.origin },
        })
        .pipe(Effect.mapError(failed("Could not start the thread")));
      const run = launched.projection.runs.find(
        (candidate) => candidate.userMessageId === messageId,
      );
      if (run === undefined) {
        return yield* new WorkflowAgentError({
          reason: `Thread ${launched.threadId} started without a turn for its first message.`,
        });
      }
      yield* showIssue(input.issue, launched.threadId);
      return { threadId: launched.threadId, turnId: run.id };
    }),
    providerStarted: Effect.fn("WorkflowAgentThreads.providerStarted")(
      function* (turn) {
        if (elsewhere(turn.environment) !== undefined) return false;
        const threadId = ThreadId.make(turn.threadId);
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
          runIds: [turn.turnId as RunId],
        });
        const run = runs[0];
        if (!run?.activeAttemptId) return false;
        const { providerTurns } = yield* threads.getThreadRecords(threadId, ["providerTurns"], {
          providerTurnAttemptIds: [run.activeAttemptId],
        });
        return providerStartedAtForRun(run, providerTurns) !== undefined;
      },
      Effect.orElseSucceed(() => false),
    ),
    result: Effect.fn("WorkflowAgentThreads.result")(function* (turn, options) {
      const environment = elsewhere(turn.environment);
      if (environment !== undefined) return yield* linked.result(turn, environment, options);
      const threadId = ThreadId.make(turn.threadId);
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(failed("Could not read the thread")));
      if (shell === null) {
        return yield* new WorkflowAgentError({
          reason: `Thread ${turn.threadId} no longer exists.`,
        });
      }
      // The newest turn already seen to end without the result, so quiet is not restarted by it.
      let quietSince = -1;
      while (true) {
        const waited = yield* threads
          .waitForThread({
            projectId: shell.projectId,
            threadId,
            runId: turn.turnId as RunId,
            timeoutMs: Duration.toMillis(WAIT_SLICE),
          })
          .pipe(Effect.mapError(failed("Could not wait for the turn")));
        let run = waited.run;
        if (waited.timedOut || run === null) continue;
        // The agent may have ended its turn to wait for something that will wake it.
        const quiet = options?.quiet;
        const readStructuredReply =
          !providerMcpEnabled && WorkbenchThreadInput.isWorkbenchThread(shell);
        const owes = (candidate: NonNullable<typeof waited.run>) =>
          !readStructuredReply &&
          candidate.status === "completed" &&
          candidate.outputSchema !== undefined &&
          candidate.output === undefined;
        while (owes(run)) {
          if (quiet === undefined) break;
          const owed: ThreadManagement.ThreadManagementWaitResult = yield* threads
            .waitForThread({
              projectId: shell.projectId,
              threadId,
              runId: run.id,
              untilOutput: true,
              timeoutMs: Duration.toMillis(quiet),
            })
            .pipe(Effect.mapError(failed("Could not wait for the turn's result")));
          if (owed.run === null) break;
          run = owed.run;
          if (!owed.timedOut) continue;
          // Quiet is counted from the thread's last turn, so one under way is waited out first.
          const latest = yield* threads
            .waitForThread({
              projectId: shell.projectId,
              threadId,
              timeoutMs: Duration.toMillis(WAIT_SLICE),
            })
            .pipe(Effect.mapError(failed("Could not wait for the thread")));
          if (latest.run === null || latest.run.id === run.id) break;
          if (!latest.timedOut && latest.run.ordinal <= quietSince) break;
          quietSince = latest.timedOut ? quietSince : latest.run.ordinal;
        }
        yield* noteLinked(threadId, turn.startedAt);
        if (run.status !== "completed") {
          // Interrupted or cancelled is someone stopping it; the rest is the turn dying.
          const ending = run.status === "failed" ? ("failed" as const) : ("stopped" as const);
          if (ending === "failed") {
            const records = yield* threads
              .getThreadRecords(threadId, ["turnItems", "providerTurns"], {
                turnItemRunId: run.id,
                providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
              })
              .pipe(Effect.orElseSucceed(() => null));
            const usage = usageForTurn(run, records?.providerTurns ?? []);
            const providerStartedAt = providerStartedAtForRun(run, records?.providerTurns ?? []);
            const validation = records?.turnItems.findLast(
              (item) =>
                item.runId === run.id &&
                item.type === "error" &&
                item.failure?.class === "validation_error",
            );
            if (validation?.type === "error" && validation.failure?.message) {
              return {
                ending,
                detail: validation.failure.message,
                reply: "",
                usage,
                ...(providerStartedAt === undefined ? {} : { providerStartedAt }),
              };
            }
            return {
              ending,
              detail: run.status,
              reply: "",
              usage,
              ...(providerStartedAt === undefined ? {} : { providerStartedAt }),
            };
          }
          return { ending, detail: run.status, reply: "", usage: { kind: "unknown" as const } };
        }
        const records = yield* threads
          .getThreadRecords(threadId, ["messages", "turnItems", "providerTurns"])
          .pipe(Effect.mapError(failed("Could not read the turn's reply")));
        const providerStartedAt = providerStartedAtForRun(run, records.providerTurns);
        const providerTurn = readStructuredReply
          ? latestProviderTurnForAttempt(
              records.providerTurns.filter((turn) => turn.nodeId === run.rootNodeId),
              run.activeAttemptId,
            )
          : undefined;
        const assistantReply =
          providerTurn === undefined
            ? undefined
            : records.turnItems
                .flatMap((item) =>
                  item.type === "assistant_message" &&
                  item.runId === run.id &&
                  item.providerTurnId === providerTurn.id &&
                  item.status === "completed" &&
                  item.text.trim()
                    ? [item]
                    : [],
                )
                .toSorted((left, right) => right.ordinal - left.ordinal)[0];
        const reply = readStructuredReply
          ? (assistantReply?.text ?? "")
          : subagentResultForRun(records, run).text;
        let output = run.output?.value;
        if (assistantReply && output === undefined && run.outputSchema !== undefined) {
          const fenced = [
            ...reply.matchAll(/(?:^|\n)```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```(?=\r?\n|$)/gi),
          ];
          const json =
            run.outputSchema.type === "string"
              ? encodeTextOutput(reply)
              : fenced.length === 1
                ? fenced[0]![1]!
                : reply;
          const checked = yield* checkOutput(run.outputSchema, json);
          if (Result.isSuccess(checked)) output = checked.success;
        }
        return {
          ending: "completed" as const,
          detail: "",
          usage: usageForTurn(run, records.providerTurns),
          reply,
          ...(providerStartedAt === undefined ? {} : { providerStartedAt }),
          ...(output === undefined ? {} : { output }),
        };
      }
    }),
    interrupt: Effect.fn("WorkflowAgentThreads.interrupt")(function* (target) {
      const environment = elsewhere(target.environment);
      if (environment !== undefined) {
        const stopped = yield* linked.interrupt(target.threadId, environment, target.turnId);
        if (stopped === "ended") return stopped;
        if (target.turnId === undefined)
          return yield* new WorkflowAgentError({
            reason: "The linked turn could not be identified.",
          });
        const terminal = yield* linked
          .result({ threadId: target.threadId, turnId: target.turnId }, environment)
          .pipe(Effect.timeoutOption(Duration.millis(STOP_SETTLE_TIMEOUT_MS)));
        if (Option.isSome(terminal)) return "stopped" as const;
        return yield* new WorkflowAgentError({
          reason: "The linked provider turn did not reach a terminal state after the stop request.",
        });
      }
      const thread = target.threadId;
      const threadId = ThreadId.make(thread);
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(failed("Could not read the thread")));
      if (shell === null) return "ended" as const;
      const stopped = yield* threads
        .interruptThread({
          projectId: shell.projectId,
          threadId,
          commandId: CommandId.make(
            `workflow:interrupt:${thread}:${target.turnId ?? ""}:${yield* Clock.currentTimeMillis}`,
          ),
          reason: "Its workflow run was cancelled",
          ...(target.turnId === undefined ? {} : { runId: target.turnId as RunId }),
        })
        .pipe(Effect.mapError(failed("Could not stop the thread")));
      if (stopped.type !== "interrupt_requested") return "ended" as const;
      // `interrupt_requested` is an acknowledgement, not terminal evidence. Wait for
      // the exact provider run to end before calling the turn stopped.
      const waited = yield* threads
        .waitForThread({
          projectId: shell.projectId,
          threadId,
          ...(target.turnId === undefined ? {} : { runId: target.turnId as RunId }),
          timeoutMs: STOP_SETTLE_TIMEOUT_MS,
        })
        .pipe(Effect.mapError(failed("Could not wait for the stopped thread")));
      if (
        !waited.timedOut &&
        waited.run !== null &&
        ThreadManagement.isTerminalRunStatus(waited.run.status)
      )
        return "stopped" as const;
      return yield* new WorkflowAgentError({
        reason: "The provider turn did not reach a terminal state after the stop request.",
      });
    }),
  });
  return checks.guard(agents);
});

export const layer = Layer.effect(WorkflowAgents, make);
