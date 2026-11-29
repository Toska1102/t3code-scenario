import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { SnapshotStep } from "@t3tools/contracts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { WorkflowAgentError } from "../workflows/WorkflowAgents.ts";
import * as DeltaFile from "./t3AgentDeltaFile.ts";

export const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry;
  const deltas = yield* Effect.serviceOption(DeltaFile.T3AgentDeltaFile);
  const checkStep = Effect.fn("WorkbenchProviderAvailability.checkStep")(function* (
    step: SnapshotStep,
  ) {
    const unavailable = (cause?: unknown) =>
      new WorkflowAgentError({
        reason: `Step "${step.name}", instance "${step.agentInstanceId}": enable and authenticate the provider and verify and enable model "${step.model}" before retrying.`,
        ...(cause === undefined ? {} : { cause }),
      });
    const providers = yield* registry.getProviders.pipe(Effect.mapError(unavailable));
    const provider = providers.find((candidate) => candidate.instanceId === step.agentInstanceId);
    const model = provider?.models.find((candidate) => candidate.slug === step.model);
    if (
      !provider ||
      !provider.enabled ||
      !provider.installed ||
      provider.auth.status !== "authenticated" ||
      provider.status === "error" ||
      provider.status === "disabled" ||
      provider.availability === "unavailable" ||
      !model
    )
      return yield* unavailable();
    const preference = Option.isSome(deltas)
      ? (yield* deltas.value.read.pipe(Effect.mapError(unavailable))).models[
          step.agentInstanceId
        ]?.[step.model]
      : undefined;
    if (!(preference?.enabled ?? Boolean(model.isDefault))) return yield* unavailable();
  });
  return { checkStep };
});
