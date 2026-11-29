import { ProviderInstanceId, type ProviderInstanceConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettingsServiceModule from "../serverSettings.ts";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import { createAgentConnectionRoutes } from "../../../../packages/workbench-adapters/src/http/agents/AgentConnectionRoutes.ts";
import {
  createT3AgentInstanceStore,
  type T3AgentSecretsPort,
  type T3AgentSettingsPort,
} from "./t3AgentInstanceStore.ts";
import { createT3AgentHealthProbe } from "./t3AgentHealthProbe.ts";
import { layerAgentConnectionRoutes } from "./agentConnectionsHttp.ts";
import * as T3AgentDeltaFile from "./t3AgentDeltaFile.ts";
import { createT3AgentConnections } from "./t3AgentConnections.ts";

export const createT3AgentSettingsPort = (
  settings: ServerSettingsServiceModule.ServerSettingsService["Service"],
): T3AgentSettingsPort => ({
  async getProviderInstance(instanceId) {
    const all = await Effect.runPromise(settings.getSettings);
    return all.providerInstances[ProviderInstanceId.make(instanceId)];
  },
  async updateProviderInstanceConfigs(edits) {
    for (const edit of edits) {
      const mutation = {
        operation: "upsert" as const,
        instanceId: ProviderInstanceId.make(edit.instanceId),
        instance: edit.config satisfies ProviderInstanceConfig,
      };
      await Effect.runPromise(settings.updateProviderInstance(mutation));
    }
  },
});

const secretsPort = (
  store: ServerSecretStore.ServerSecretStore["Service"],
  resolver: SecretResolverCore.SecretResolver["Service"],
): T3AgentSecretsPort => {
  const decoder = new TextDecoder();
  return {
    async readStored(name) {
      const value = await Effect.runPromise(store.get(name));
      return Option.isSome(value) ? decoder.decode(value.value) : undefined;
    },
    async resolveReference(reference) {
      const values = await Effect.runPromise(resolver.read([reference]));
      return values[0];
    },
  };
};

export const layerWorkbenchAgentConnections = Layer.unwrap(
  Effect.gen(function* () {
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const settings = yield* ServerSettingsServiceModule.ServerSettingsService;
    const secretStore = yield* ServerSecretStore.ServerSecretStore;
    const resolver = yield* SecretResolverCore.SecretResolver;
    const config = yield* ServerConfig.ServerConfig;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const deltaFile = yield* T3AgentDeltaFile.T3AgentDeltaFile.pipe(
      Effect.provide(T3AgentDeltaFile.layer(config.stateDir)),
    );
    const deltas = {
      read: () => runPromise(deltaFile.read),
      write: (value: Parameters<typeof deltaFile.write>[0]) => runPromise(deltaFile.write(value)),
    };

    const store = createT3AgentInstanceStore({
      snapshots: () => runPromise(registry.getProviders),
      settings: createT3AgentSettingsPort(settings),
      secrets: secretsPort(secretStore, resolver),
      deltas,
    });
    const probe = createT3AgentHealthProbe({
      refresh: async (instanceId, signal) => {
        const snapshots = await runPromise(
          registry.refreshInstance(ProviderInstanceId.make(instanceId)),
          { signal },
        );
        const snapshot = snapshots.find((candidate) => candidate.instanceId === instanceId);
        if (!snapshot) throw new Error("Provider instance is unavailable.");
        return snapshot;
      },
    });
    const service = createT3AgentConnections({ store, probe });
    return layerAgentConnectionRoutes(createAgentConnectionRoutes(service));
  }),
);
