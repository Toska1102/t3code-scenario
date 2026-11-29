import { createHash } from "node:crypto";
import * as NodePath from "node:path";
import { CommandId, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Context from "effect/Context";
import { ServerConfig } from "../config.ts";
import * as FileSystem from "effect/FileSystem";
import { ProjectOperationError, ProjectService } from "../project/ProjectService.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export function goalProjectLocation(stateDir: string, projectId: string, directory: string | null) {
  return {
    workspaceRoot: directory ?? NodePath.join(stateDir, "workbench-projects", hash(projectId)),
    createWorkspaceRootIfMissing: directory === null,
  };
}

export class GoalProject extends Context.Service<
  GoalProject,
  {
    readonly resolve: (
      projectId: string,
      directory: string | null,
      title: string,
    ) => Effect.Effect<ProjectId, import("../project/ProjectService.ts").ProjectServiceError>;
  }
>()("t3/workbench/GoalProject") {}

export const layer = Layer.effect(
  GoalProject,
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig;
    const projects = yield* ProjectService;
    const fs = yield* FileSystem.FileSystem;
    return GoalProject.of({
      resolve: Effect.fn("GoalProject.resolve")(function* (projectId, directory, title) {
        const location = goalProjectLocation(stateDir, projectId, directory);
        if (location.createWorkspaceRootIfMissing) {
          yield* fs
            .makeDirectory(location.workspaceRoot, { recursive: true, mode: 0o700 })
            .pipe(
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
        const key = `workbench:${hash(JSON.stringify([projectId, location.workspaceRoot]))}`;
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
);
