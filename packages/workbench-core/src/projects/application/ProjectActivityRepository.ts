import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ActivitySources } from "../domain/ProjectActivity.ts";
import type { ProjectChatCursor, ProjectChatPage } from "./ProjectChat.ts";

export class ProjectActivityRepositoryError extends Schema.TaggedError<ProjectActivityRepositoryError>()(
  "ProjectActivityRepositoryError",
  { operation: Schema.String, cause: Schema.Defect() },
) {}

export class ProjectActivityRepository extends Context.Service<
  ProjectActivityRepository,
  {
    readonly read: (
      projectId: string,
      actor: string,
    ) => Effect.Effect<ActivitySources, ProjectActivityRepositoryError>;
    readonly readChat: (
      projectId: string,
      cursor: ProjectChatCursor,
    ) => Effect.Effect<ProjectChatPage, ProjectActivityRepositoryError>;
  }
>()("@t3tools/workbench-core/projects/application/ProjectActivityRepository") {}
