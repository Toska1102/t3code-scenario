import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { PiDriver } from "../../../../packages/provider-pi/src/server/driver.ts";
import { PiSettings } from "@t3tools/provider-pi/settings";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AgentConnections } from "../../../../packages/workbench-core/src/agents/application/AgentConnections.ts";
import { createT3AgentInstanceStore, emptyWorkbenchAgentDeltas } from "./t3AgentInstanceStore.ts";

const decodeProvider = Schema.decodeEffect(ServerProvider);
const decodeSettings = Schema.decodeEffect(PiSettings);
const preferences = ServerSettings.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
);
const runtime = Layer.mergeAll(
  TestProviderHost.layer({ runBackgroundWork: false }),
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected HTTP")),
  ),
);

const connections = (
  settings: ServerSettings.ServerSettingsService["Service"],
  snapshot: ServerProvider,
) =>
  new AgentConnections({
    store: createT3AgentInstanceStore({
      snapshots: async () => [snapshot],
      settings: {
        getProviderInstance: async (id) =>
          (await Effect.runPromise(settings.getSettings)).providerInstances[
            ProviderInstanceId.make(id)
          ],
        updateProviderInstanceConfigs: async (edits) => {
          for (const edit of edits)
            await Effect.runPromise(
              settings.updateProviderInstance({
                operation: "upsert",
                instanceId: ProviderInstanceId.make(edit.instanceId),
                instance: edit.config,
              }),
            );
        },
      },
      secrets: { readStored: async () => undefined, resolveReference: async () => undefined },
      deltas: { read: async () => emptyWorkbenchAgentDeltas(), write: async () => {} },
    }),
  });

it.live(
  "round trips Pi's directory through real preferences and a native RPC launch, then clears it",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const executable = `${stateDir}/pi-fixture`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(
        executable,
        `#!${process.execPath}
import readline from 'node:readline';
if (process.argv.includes('--version')) { console.log('pi 1.0.2'); process.exit(0); }
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  const data = request.type === 'get_commands' ? { commands: [{
    name: 'skill:' + process.env.PI_CODING_AGENT_DIR, source: 'skill',
    sourceInfo: { scope: 'user', path: process.env.PI_CODING_AGENT_DIR + '/SKILL.md' }
  }] } : request.type === 'get_available_models' ? { models: [] } : {};
  console.log(JSON.stringify({ type: 'response', id: request.id, success: true, data }));
});
`,
      );
      yield* fs.chmod(executable, 0o755);
      const instanceId = ProviderInstanceId.make("pi-work");
      const snapshot = yield* decodeProvider({
        instanceId,
        driver: "pi",
        enabled: true,
        installed: true,
        version: "1.0.2",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-11-29T00:00:00Z",
        models: [],
      });
      const configure = Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make("pi"),
            enabled: true,
            environment: [
              { name: "PI_CODING_AGENT_DIR", value: `${stateDir}/inherited`, sensitive: false },
            ],
            config: { binaryPath: executable },
          },
        });
        const service = connections(settings, snapshot);
        yield* Effect.promise(() =>
          service.saveInstance(instanceId, {
            launch: { executable, configDir: `${stateDir}/custom directory` },
            envVars: [
              { name: "PI_CODING_AGENT_DIR", value: `${stateDir}/inherited`, secret: false },
            ],
          }),
        );
      });
      yield* configure.pipe(Effect.provide(Layer.fresh(preferences)));
      for (const directory of [`${stateDir}/custom directory`, ""])
        yield* Effect.gen(function* () {
          const settings = yield* ServerSettings.ServerSettingsService;
          const saved = (yield* settings.getSettings).providerInstances[instanceId]!;
          const config = yield* decodeSettings(saved.config ?? {});
          expect(config.homePath).toBe(directory);
          const service = connections(settings, snapshot);
          const reloaded = yield* Effect.promise(() => service.getSnapshot());
          expect(reloaded.instances[0]!.launch.configDir ?? "").toBe(directory);
          const instance = yield* PiDriver.create({
            instanceId,
            displayName: undefined,
            accentColor: undefined,
            enabled: true,
            environment: (saved.environment ?? []).flatMap((variable) =>
              typeof variable.value === "string" ? [{ ...variable, value: variable.value }] : [],
            ),
            config,
          });
          const discovered = yield* instance.snapshotForCwd!(stateDir);
          expect(discovered.skills.map((skill) => skill.name)).toContain(
            directory || `${stateDir}/inherited`,
          );
          yield* Effect.promise(() =>
            service.saveInstance(instanceId, {
              launch: { executable, configDir: "" },
              envVars: reloaded.instances[0]!.envVars,
            }),
          );
        }).pipe(Effect.provide(Layer.fresh(preferences)));
    }).pipe(
      Effect.provide(
        runtime.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-pi-directory-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
      Effect.scoped,
    ),
);
