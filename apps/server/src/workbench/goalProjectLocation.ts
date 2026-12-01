import { hashTelemetryId as hash } from "@t3tools/shared/telemetryId";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The same pure path calculation is used before the runtime project is created.
import * as NodePath from "node:path";
import { CommandId, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import { ServerConfig } from "../config.ts";
import * as FileSystem from "effect/FileSystem";
import { ProjectOperationError, ProjectService } from "../project/ProjectService.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const encodeProjectLocation = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export function goalProjectLocation(stateDir: string, projectId: string, directory: string | null) {
  return {
    workspaceRoot: directory ?? NodePath.join(stateDir, "workbench-projects", hash(projectId)),
    createWorkspaceRootIfMissing: directory === null,
  };
}

export function goalNativeProjectId(stateDir: string, projectId: string, directory: string | null) {
  const { workspaceRoot } = goalProjectLocation(stateDir, projectId, directory);
  return ProjectId.make(`workbench:${hash(encodeProjectLocation([projectId, workspaceRoot]))}`);
}

export class GoalProject extends Context.Service<
  GoalProject,
  {
    readonly find: (
      projectId: string,
      directory: string | null,
    ) => Effect.Effect<ProjectId | undefined, ProjectOperationError>;
    readonly resolve: (
      projectId: string,
      directory: string | null,
      title: string,
    ) => Effect.Effect<ProjectId, import("../project/ProjectService.ts").ProjectServiceError>;
  }
>()("t3/workbench/goalProjectLocation/GoalProject") {}

export const layer = Layer.effect(
  GoalProject,
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig;
    const projects = yield* ProjectService;
    const storedProjects = yield* ProjectStore.ProjectStoreV2;
    const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
    const fs = yield* FileSystem.FileSystem;
    return GoalProject.of({
      find: Effect.fn("GoalProject.find")(function* (projectId, directory) {
        const location = goalProjectLocation(stateDir, projectId, directory);
        const project = yield* workspacePaths
          .normalizeWorkspaceRoot(location.workspaceRoot, { createIfMissing: false })
          .pipe(
            Effect.flatMap((workspaceRoot) =>
              storedProjects.findActiveByWorkspaceRoot(workspaceRoot),
            ),
            Effect.mapError(
              (cause) =>
                new ProjectOperationError({
                  operation: "read-project",
                  workspaceRoot: location.workspaceRoot,
                  cause,
                }),
            ),
          );
        return Option.isSome(project) ? project.value.projectId : undefined;
      }),
      resolve: Effect.fn("GoalProject.resolve")(function* (projectId, directory, title) {
        const location = goalProjectLocation(stateDir, projectId, directory);
        if (location.createWorkspaceRootIfMissing) {
          yield* fs.makeDirectory(location.workspaceRoot, { recursive: true, mode: 0o700 }).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectOperationError({
                  operation: "normalize-workspace",
                  workspaceRoot: location.workspaceRoot,
                  cause,
                }),
            ),
          );
        }
        const key = goalNativeProjectId(stateDir, projectId, directory);
        const { project } = yield* projects.bootstrap({
          ...location,
          title,
          projectId: ProjectId.make(key),
          commandId: CommandId.make(key),
        });
        return project.id;
      }),
    });
  }),
).pipe(Layer.provide(ProjectStore.layer), Layer.provide(WorkspacePaths.layer));
