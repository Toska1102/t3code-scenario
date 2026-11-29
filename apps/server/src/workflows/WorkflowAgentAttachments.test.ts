import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { ProjectRepository } from "@t3tools/workbench-core";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as Files from "../workbench/files/WorkbenchFiles.ts";
import { WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowAgentThreads from "./WorkflowAgentThreads.ts";
import { unavailable, WorkflowForge } from "./WorkflowForge.ts";

it.effect(
  "dispatch and direct goal turns receive real pinned attachments through the production thread adapter",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "wb-thread-files-" });
      const fileLayer = Files.layerAt({ storageRoot: root }).pipe(
        Layer.provide(
          Layer.mock(ProjectRepository.ProjectRepository)({
            findById: () => Effect.succeed({ id: "project" } as never),
          }),
        ),
        Layer.provide(
          Layer.succeed(Files.WorkbenchFileTasks, {
            get: (taskId) =>
              Effect.succeed({
                projectId: "project",
                taskId,
                attemptId: "attempt",
                ownerId: "owner",
                status: "launched" as const,
              }),
            complete: () => Effect.void,
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const files = yield* Files.WorkbenchFiles;
        const actor = { kind: "workbench-admin", userId: "owner" } as const;
        const material = yield* files.stage({
          scope: { kind: "project", projectId: "project" },
          actor,
          file: {
            name: "notes.txt",
            mimeType: "text/plain",
            bytes: new TextEncoder().encode("provider receives these bytes"),
          },
        });
        for (const taskId of ["dispatch-task", "goal-task"])
          yield* files.capture({
            projectId: "project",
            taskId,
            actor,
            materialIds: [material.materialId],
          });
        yield* files.remove({ projectId: "project", actor, materialId: material.materialId });
        const received: (readonly { readonly id: string }[])[] = [];
        const threads = WorkflowAgentThreads.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Files.WorkbenchFiles, files),
              Layer.mock(ProviderRegistry)({}),
              Layer.mock(ServerEnvironment)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
              }),
              Layer.mock(ThreadManagementService)({
                getThreadShell: () =>
                  Effect.succeed({ projectId: "runtime-project", deletedAt: null } as never),
                sendToThread: (request) =>
                  Effect.sync(() => {
                    received.push(request.attachments ?? []);
                    return { run: { id: "goal-turn" } } as never;
                  }),
              }),
              Layer.mock(ThreadLaunchService)({
                launch: (request) =>
                  Effect.sync(() => {
                    if (!request.initialMessage) throw new Error("Expected an initial message");
                    received.push(request.initialMessage.attachments ?? []);
                    return {
                      threadId: request.threadId,
                      projection: {
                        runs: [
                          { id: "dispatch-turn", userMessageId: request.initialMessage.messageId },
                        ],
                      },
                    } as never;
                  }),
              }),
              Layer.mock(ThreadIssueService)({}),
              Layer.mock(ProjectService)({ getById: () => Effect.succeedSome({} as never) }),
              Layer.mock(ServerSettingsService)({
                getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
              }),
              Layer.mock(PeerLinks)({}),
              Layer.mock(PeerMcpClient)({}),
              Layer.succeed(WorkflowForge, unavailable),
              NodeCrypto.layer,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const agents = yield* WorkflowAgents;
          for (const taskId of ["dispatch-task", "goal-task"]) {
            const input = {
              key: taskId,
              origin: { runId: "attempt", workflow: "workbench", step: "execute" },
              title: taskId,
              prompt: "Read the attachment",
              outputSchema: undefined,
              model: { instanceId: "provider", model: "test" },
              project: "runtime-project",
              thread: taskId === "goal-task" ? "existing-thread" : undefined,
              environment: undefined,
              materials: {
                projectId: "project",
                taskId,
                ownerId: "owner",
                materialIds: [material.materialId],
              },
            };
            yield* agents.start(input);
            const remote = yield* agents
              .start({ ...input, environment: "remote" })
              .pipe(Effect.flip);
            assert.include(remote.reason, "staged in the target environment");
          }
        }).pipe(Effect.provide(threads));
        assert.lengthOf(received, 2);
        for (const attachments of received) {
          assert.lengthOf(attachments, 1);
          const attachmentPath = resolveAttachmentPathById({
            attachmentsDir: `${root}/attachments`,
            attachmentId: attachments[0]!.id,
          });
          assert.equal(yield* fs.readFileString(attachmentPath!), "provider receives these bytes");
        }
      }).pipe(Effect.provide(fileLayer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
