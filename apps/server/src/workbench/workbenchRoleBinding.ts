import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { isModelDispatchable } from "../../../../packages/workbench-core/src/agents/domain/AgentAvailability.ts";
import type { OrgNode } from "../../../../packages/workbench-core/src/teams/organization/Organization.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkflowProviderChecks from "../workflows/WorkflowProviderChecks.ts";
import * as T3AgentDeltaFile from "./t3AgentDeltaFile.ts";
import { modelsForInstance } from "./t3AgentInstanceStore.ts";
import { GoalError, storageFailure } from "./WorkbenchGoalStore.ts";

const invalid = (message: string) =>
  new GoalError({ status: 422, code: "not_executable", message });

export const makeRoleBinding = Effect.gen(function* () {
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const agentDeltas = yield* T3AgentDeltaFile.T3AgentDeltaFile;
  const checks = yield* WorkflowProviderChecks.make;
  const resolve = Effect.fn("WorkbenchRoleBinding.resolve")(function* (node: OrgNode | undefined) {
    if (
      !node ||
      node.type !== "role" ||
      node.assignee?.kind !== "agent" ||
      !node.models[0]?.trim()
    ) {
      return yield* invalid(
        "A required role has no runnable agent and model. Fix its binding and reply here to retry.",
      );
    }
    const model = { instanceId: node.assignee.instanceId, model: node.models[0] };
    const provider = (yield* providers.getProviders).find(
      (item) => item.instanceId === model.instanceId,
    );
    const configured = (yield* settings.getSettings.pipe(Effect.mapError(storageFailure)))
      .providerInstances[ProviderInstanceId.make(model.instanceId)];
    const deltas = yield* agentDeltas.read.pipe(Effect.mapError(storageFailure));
    if (
      !provider ||
      !(configured?.enabled ?? provider.enabled) ||
      !provider.installed ||
      provider.auth.status !== "authenticated" ||
      provider.status === "error" ||
      provider.status === "disabled" ||
      provider.availability === "unavailable" ||
      !modelsForInstance(provider, deltas).some(
        (item) => item.id === model.model && isModelDispatchable(item),
      )
    ) {
      return yield* invalid(
        `Role ${node.name} has an unavailable provider or model. Restore its connection and reply here to retry.`,
      );
    }
    return model;
  });
  const resolveWorkflow = Effect.fn("WorkbenchRoleBinding.resolveWorkflow")(function* (
    node: OrgNode | undefined,
  ) {
    const model = yield* resolve(node);
    if (node && (node.tools !== null || node.tokenLimit !== null)) {
      const issues = yield* checks.checkStep({
        step: node.id,
        instanceId: model.instanceId,
        limits: {
          tools: node.tools ?? [],
          totalTokens: node.tokenLimit ?? Number.MAX_SAFE_INTEGER,
        },
      });
      if (issues.length > 0)
        return yield* invalid(
          `Role ${node.name} requires limits this provider cannot enforce. Update the role constraints and reply here to retry.`,
        );
    }
    return model;
  });
  return { resolve, resolveWorkflow };
});
