import type { ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { readAgentTrail, type AgentTrailCall, type AgentTrailRead } from "./agentTrail.ts";

export class AgentTrail extends Context.Service<
  AgentTrail,
  {
    readonly read: (input: {
      readonly projectId: ProjectId;
      readonly worktreePath: string | null;
      readonly stepId: string;
      readonly calls: readonly AgentTrailCall[];
    }) => Effect.Effect<AgentTrailRead>;
  }
>()("t3/workbench/AgentTrailService/AgentTrail") {}

const make = Effect.gen(function* () {
  const home = yield* HostProcess.HomeDirectory;
  const projects = yield* ProjectStore.ProjectStoreV2;
  return AgentTrail.of({
    read: Effect.fn("AgentTrail.read")(function* (input) {
      if (input.calls.length === 0) return { status: "unlinked", activities: [] } as const;
      const project = yield* projects.get(input.projectId).pipe(Effect.orElseSucceed(Option.none));
      if (Option.isNone(project)) return { status: "unlinked", activities: [] } as const;
      const projectRoot = project.value.workspaceRoot;
      return yield* Effect.tryPromise({
        try: () =>
          readAgentTrail({
            home,
            projectRoot,
            workspace: input.worktreePath ?? projectRoot,
            stepId: input.stepId,
            calls: input.calls,
          }),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => ({ status: "not_connected", activities: [] }) as const));
    }),
  });
});

export const layer = Layer.effect(AgentTrail, make).pipe(Layer.provide(ProjectStore.layer));
