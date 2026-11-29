import type { ProviderInstanceConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettingsServiceModule from "../serverSettings.ts";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import * as AgentConnectionsModule from "../../../../packages/workbench-core/src/agents/application/AgentConnections.ts";
import { createAgentConnectionRoutes } from "../../../../packages/workbench-adapters/src/http/agents/AgentConnectionRoutes.ts";
import { HttpServer } from "effect/http";
import {
  createT3AgentInstanceStore,
  type T3AgentDeltaFilePort,
  type T3AgentSecretsPort,
  type T3AgentSettingsPort,
  type WorkbenchAgentDeltas,
} from "./t3AgentInstanceStore.ts";
import { createT3AgentHealthProbe } from "./t3AgentHealthProbe.ts";
import { layerAgentConnectionRoutes } from "./agentConnectionsHttp.ts";

/**
 * Composition for the Agent connection dialog on a T3 server. Ticket 01 owns
 * the final registration in `layerMakeRoutes` (server.ts).
 */

const DELTAS_FILE_NAME = "workbench-agent-deltas.json";

const readJsonFile = async (path: string): Promise<unknown> => {
  try {
    return JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(path, "utf8")));
  } catch {
    return undefined;
  }
};

const deltaFile = (stateDir: string): T3AgentDeltaFilePort => {
  const path = `${stateDir}/${DELTAS_FILE_NAME}`;
  return {
    async read() {
      const parsed = await readJsonFile(path);
      const deltas = (parsed ?? {}) as Partial<WorkbenchAgentDeltas>;
      return {
        defaultInstanceId: deltas.defaultInstanceId,
        models: deltas.models ?? {},
        customModels: deltas.customModels ?? {},
        lastCheck: deltas.lastCheck ?? {},
      };
    },
    async write(deltas) {
      const fs = await import("node:fs/promises");
      await fs.mkdir(stateDir, { recursive: true });
      await fs.writeFile(path, JSON.stringify(deltas, null, 2), "utf8");
    },
  };
};

const settingsPort = (
  settings: ServerSettingsServiceModule.ServerSettingsService["Service"],
): T3AgentSettingsPort => ({
  async getProviderInstance(instanceId) {
    const all = await Effect.runPromise(settings.getSettings);
    return all.providerInstances[instanceId];
  },
  async updateProviderInstanceConfigs(edits) {
    for (const edit of edits) {
      const mutation = {
        operation: "upsert" as const,
        instanceId: edit.instanceId,
        instance: edit.config satisfies ProviderInstanceConfig,
      };
      await Effect.runPromise(settings.updateProviderInstance(mutation));
    }
  },
});

const secretsPort = (
  store: ServerSecretStore.ServerSecretStore["Service"],
  resolver: SecretResolver.SecretResolver["Service"],
): T3AgentSecretsPort => {
  const decoder = new TextDecoder();
  return {
    async readStored(name) {
      const value = await Effect.runPromise(store.get(name));
      return Option.isSome(value) ? decoder.decode(value.value) : undefined;
    },
    async writeStored(name, value) {
      await Effect.runPromise(store.set(name, new TextEncoder().encode(value)));
    },
    async resolveReference(reference) {
      const values = await Effect.runPromise(resolver.read([reference]));
      return values[0];
    },
  };
};

export const layerWorkbenchAgentConnections = Layer.mergeAll(
  Layer.unwrapEffect(
    Effect.gen(function* () {
      const registry = yield* ProviderRegistry.ProviderRegistry;
      const settings = yield* ServerSettingsServiceModule.ServerSettingsService;
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const resolver = yield* SecretResolverCore.SecretResolver;
      const config = yield* ServerConfig.ServerConfig;

      const store = createT3AgentInstanceStore({
        snapshots: () => Effect.runPromise(registry.getProviders),
        settings: settingsPort(settings),
        secrets: secretsPort(secretStore, resolver),
        deltas: deltaFile(config.stateDir),
      });
      const probe = createT3AgentHealthProbe({
        refresh: (instanceId) =>
          Effect.runPromise(
            registry.refreshInstance(instanceId as Parameters<typeof registry.refreshInstance>[0]),
          ),
      });
      const service = new AgentConnectionsModule.AgentConnections({ store, probe });
      return layerAgentConnectionRoutes(createAgentConnectionRoutes(service)).pipe(
        Layer.provideMerge(HttpServer.layerServices),
      );
    }),
  ),
);
