import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentHttpApi,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  SecretProviderKind,
  ServerProvider,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { SECRET_MASK } from "../../../../packages/workbench-core/src/agents/domain/AgentAvailability.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as Etag from "effect/http/Etag";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as T3AgentDeltaFile from "./t3AgentDeltaFile.ts";
import { createT3AgentConnections } from "./t3AgentConnections.ts";
import { createT3AgentInstanceStore, emptyWorkbenchAgentDeltas } from "./t3AgentInstanceStore.ts";
import {
  createT3AgentSettingsPort,
  layerWorkbenchAgentConnections,
} from "./workbenchAgentConnections.ts";

const DEV_TOKEN = "synthetic-provider-test-dev-token-long-enough";
const SECRET = "synthetic-provider-env-credential";
class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return {
      ...config,
      mode: "web" as const,
      devUrl: new URL("http://127.0.0.1:5173"),
      devAuthToken: Redacted.make(DEV_TOKEN),
    };
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-http-" })));

const snapshot = Schema.decodeSync(ServerProvider)({
  instanceId: "codex-work",
  driver: "codex",
  displayName: "Codex work",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-29T00:00:00.000Z",
  models: [],
});
const layerRegistry = Layer.succeed(ProviderRegistry.ProviderRegistry, {
  getProviders: Effect.succeed([snapshot]),
  refreshInstance: () => Effect.succeed([snapshot]),
} as unknown as ProviderRegistry.ProviderRegistry["Service"]);

const layerSecrets = ServerSecretStore.layer.pipe(Layer.provide(layerConfig));
const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerSecrets),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);

const layerRoutes = Layer.mergeAll(
  layerWorkbenchAgentConnections.pipe(
    Layer.provide(layerRegistry),
    Layer.provide(
      ServerSettings.layerTest({
        providerInstances: {
          [ProviderInstanceId.make("codex-work")]: {
            driver: ProviderDriverKind.make("codex"),
            environment: [{ name: "API_KEY", value: SECRET, sensitive: true }],
          },
        },
      }),
    ),
    Layer.provide(
      Layer.succeed(SecretResolver.SecretResolver, {
        read: () => Effect.succeed([]),
        invalidate: () => Effect.void,
        label: () => Effect.succeed("Test"),
      }),
    ),
  ),
  HttpApiBuilder.layer(AuthTestApi).pipe(
    Layer.provide(AuthHttp.layer),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
  ),
).pipe(
  Layer.provideMerge(layerAuth),
  Layer.provide(layerSecrets),
  Layer.provide(layerConfig),
  Layer.provideMerge(
    HttpPlatform.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provideMerge(Etag.layerWeak),
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.live(
  "composes the real adapter and authenticates a browser-session GET without exposing credentials",
  () =>
    Effect.gen(function* () {
      const context = Context.make(
        SecureRandom.SecureRandom,
        yield* SecureRandom.SecureRandom,
      ).pipe(
        Context.add(ServerSecretStore.ServerSecretStore, {
          get: () => Effect.succeedNone,
          set: () => Effect.void,
          create: () => Effect.void,
          getOrCreateRandom: () => Effect.die("Browser-session GET does not create secrets."),
          remove: () => Effect.void,
        }),
      );
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
        (app) =>
          Effect.promise(async () => {
            const url = "http://127.0.0.1/api/workbench/agents";
            expect((await app.handler(new Request(url), context)).status).toBe(401);
            const session = await app.handler(
              new Request("http://127.0.0.1/api/auth/browser-session", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ credential: DEV_TOKEN }),
              }),
              context,
            );
            expect(session.status).toBe(200);
            const cookie = session.headers
              .getSetCookie()
              .map((entry) => entry.split(";", 1)[0])
              .join("; ");
            const response = await app.handler(new Request(url, { headers: { cookie } }), context);
            expect(response.status).toBe(200);
            const text = await response.text();
            expect(text).not.toContain(SECRET);
            expect(text).not.toContain(DEV_TOKEN);
            expect(JSON.parse(text)).toMatchObject({
              totalCount: 1,
              instances: [{ instanceId: "codex-work", envVars: [{ value: "••••••••" }] }],
            });
          }),
        (app) => Effect.promise(() => app.dispose()),
      );
    }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("preserves a Settings write that commits while Workbench is preparing to save", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const instanceId = snapshot.instanceId;
    const driver = snapshot.driver;
    const oldReference = {
      provider: SecretProviderId.make("fixture-vault"),
      reference: "op://fixture/item/old-key",
    };
    const reference = { ...oldReference, reference: "op://fixture/item/new-key" };
    yield* settings.updateProviderInstance(
      {
        operation: "upsert",
        instanceId,
        instance: {
          driver,
          displayName: "Original account",
          config: { binaryPath: "original-codex", launchArgs: "--profile original" },
          environment: [
            { name: "MODE", value: "original", sensitive: false },
            { name: "API_KEY", value: oldReference, sensitive: true },
            { name: "RETIRED", value: "old-mode", sensitive: false },
          ],
        },
      },
      {
        secretProviders: {
          [oldReference.provider]: {
            kind: SecretProviderKind.make("one_password"),
            label: "Fixture vault",
            config: { account: "fixture" },
          },
        },
      },
    );

    const reachedWrite = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    const port = createT3AgentSettingsPort(settings);
    const service = createT3AgentConnections({
      store: createT3AgentInstanceStore({
        snapshots: async () => [snapshot],
        settings: {
          ...port,
          async updateProviderInstanceConfigs(...args) {
            reachedWrite.resolve();
            await releaseWrite.promise;
            return port.updateProviderInstanceConfigs(...args);
          },
        },
        secrets: { readStored: async () => undefined, resolveReference: async () => undefined },
        deltas: { read: async () => emptyWorkbenchAgentDeltas(), write: async () => {} },
      }),
    });
    const workbenchSave = yield* Effect.promise(() =>
      service.saveInstance(instanceId, {
        launch: { executable: "workbench-codex", args: "--profile original" },
        envVars: [
          { name: "MODE", value: "workbench", secret: false },
          { name: "API_KEY", value: SECRET_MASK, secret: true },
          { name: "RETIRED", value: "old-mode", secret: false },
        ],
      }),
    ).pipe(Effect.forkChild({ startImmediately: true }));

    const model = { instanceId, model: "fixture-model" };
    yield* Effect.gen(function* () {
      yield* Effect.raceFirst(
        Effect.promise(() => reachedWrite.promise),
        Fiber.join(workbenchSave).pipe(
          Effect.andThen(
            Effect.die("Workbench save completed before reaching the settings write."),
          ),
        ),
      );
      yield* settings.updateProviderInstance(
        {
          operation: "upsert",
          instanceId,
          instance: {
            driver,
            displayName: "Renamed account",
            enabled: false,
            config: { binaryPath: "original-codex", launchArgs: "--profile settings" },
            environment: [
              { name: "MODE", value: "original", sensitive: false },
              { name: "API_KEY", value: reference, sensitive: true },
              { name: "ADDED", value: "settings", sensitive: false },
            ],
          },
        },
        { defaultModelSelection: model },
      );
    }).pipe(Effect.ensuring(Effect.sync(() => releaseWrite.resolve())));
    yield* Fiber.join(workbenchSave);

    const saved = yield* ServerSettings.readServerSettingsFromDisk;
    expect(saved.providerInstances[instanceId]).toMatchObject({
      displayName: "Renamed account",
      enabled: false,
      config: { binaryPath: "workbench-codex", launchArgs: "--profile settings" },
      environment: [
        { name: "MODE", value: "workbench", sensitive: false },
        { name: "API_KEY", value: reference, sensitive: true },
        { name: "ADDED", value: "settings", sensitive: false },
      ],
    });
    expect(saved.defaultModelSelection).toEqual(model);
  }).pipe(
    Effect.provide(
      ServerSettings.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-race-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.provideMerge(ManagedPolicy.layerTest()),
      ),
    ),
  ),
);

it.effect.each([
  { stage: "rejected settings rename", committed: false, leaveJournal: false },
  { stage: "failed secret restoration", committed: false, leaveJournal: true },
  { stage: "rejected delta rename", committed: true, leaveJournal: true },
  { stage: "post-rename settings error", committed: true, leaveJournal: false },
] as const)(
  "recovers a provider and delta save after $stage",
  ({ stage, committed, leaveJournal }) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const deltaPath = path.join(config.stateDir, "workbench-agent-deltas.json");
      const journalPath = path.join(config.secretsDir, "settings-write-journal.json");
      const instanceId = snapshot.instanceId;
      const secondId = ProviderInstanceId.make("claude-work");
      const firstSecret = "synthetic-recovery-before";
      const nextSecret = "synthetic-recovery-after";
      const reference = {
        provider: SecretProviderId.make("fixture-vault"),
        reference: "fixture-reference",
      };
      const before = {
        ...emptyWorkbenchAgentDeltas(),
        defaultInstanceId: instanceId,
        models: { [instanceId]: { "fixture-model": { favorite: true } } },
      };
      const after = { ...before, defaultInstanceId: secondId };
      let armed = false;
      let settingsRenameRejected = false;
      const renameFailure = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "rename",
        description: "Injected commit failure.",
      });
      const failingFileSystem = FileSystem.FileSystem.of({
        ...fs,
        rename: (source, destination) =>
          Effect.suspend(() => {
            if (!armed) return fs.rename(source, destination);
            if (stage === "post-rename settings error" && destination === config.settingsPath) {
              return fs
                .rename(source, destination)
                .pipe(Effect.andThen(Effect.fail(renameFailure)));
            }
            if (
              destination === (stage === "rejected delta rename" ? deltaPath : config.settingsPath)
            ) {
              settingsRenameRejected = destination === config.settingsPath;
              return Effect.fail(renameFailure);
            }
            if (
              settingsRenameRejected &&
              stage === "failed secret restoration" &&
              path.dirname(destination) === config.secretsDir
            ) {
              return Effect.fail(renameFailure);
            }
            return fs.rename(source, destination);
          }),
      });
      const layerSettings = ServerSettings.layer.pipe(
        Layer.provideMerge(ServerSecretStore.layer),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provideMerge(ManagedPolicy.layerTest()),
      );
      const firstProcess = layerSettings.pipe(
        Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, failingFileSystem)),
      );

      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const deltaFile = yield* T3AgentDeltaFile.T3AgentDeltaFile;
        yield* settings.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: snapshot.driver,
              config: { homePath: "/fixture/codex" },
              environment: [
                { name: "TOKEN", value: firstSecret, sensitive: true },
                { name: "BEFORE", value: reference, sensitive: true },
              ],
            },
            [secondId]: { driver: ProviderDriverKind.make("claudeAgent") },
          },
          defaultModelSelection: { instanceId, model: "fixture-model" },
          secretProviders: {
            [reference.provider]: {
              kind: SecretProviderKind.make("one_password"),
              label: "Fixture vault",
              config: { account: "fixture" },
            },
          },
        });
        yield* deltaFile.write(before);
        armed = true;
        const port = createT3AgentSettingsPort(settings);
        const completed = stage === "post-rename settings error";
        yield* Effect.promise(async () => {
          const save = port.updateProviderInstanceConfigs(
            [
              {
                instanceId,
                update: async (current) => ({
                  ...current!,
                  environment: [
                    { name: "TOKEN", value: nextSecret, sensitive: true },
                    { name: "AFTER", value: reference, sensitive: true },
                  ],
                }),
              },
              {
                instanceId: secondId,
                update: async (current) => ({ ...current!, enabled: false }),
              },
            ],
            after,
          );
          if (completed) await save;
          else await expect(save).rejects.toThrow();
        });
        expect(yield* fs.exists(journalPath)).toBe(leaveJournal);
        if (leaveJournal && (yield* HostProcess.Platform) !== "win32") {
          expect((yield* fs.stat(journalPath)).mode & 0o777).toBe(0o600);
        }
        expect(JSON.parse(yield* fs.readFileString(deltaPath))).toEqual(completed ? after : before);
      }).pipe(Effect.provide(Layer.merge(T3AgentDeltaFile.layer(config.stateDir), firstProcess)));

      if (leaveJournal) {
        yield* ServerSettings.ServerSettingsService.pipe(
          Effect.flatMap((settings) => settings.getSettings),
          Effect.provide(
            ServerSettings.layerCliReader.pipe(
              Layer.provide(ServerSecretStore.layer),
              Layer.provide(SqlitePersistence.layerMemory),
              Layer.provide(ManagedPolicy.layerTest()),
            ),
          ),
        );
        expect(yield* fs.exists(journalPath)).toBe(true);
      }

      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const deltaFile = yield* T3AgentDeltaFile.T3AgentDeltaFile;
        expect(yield* deltaFile.read).toEqual(committed ? after : before);
        expect(yield* fs.exists(journalPath)).toBe(false);
        const restored = yield* settings.getSettings;
        expect(restored.providerInstances[instanceId]).toMatchObject({
          config: { homePath: "/fixture/codex" },
          environment: [
            { name: "TOKEN", value: committed ? nextSecret : firstSecret, sensitive: true },
            { name: committed ? "AFTER" : "BEFORE", value: reference, sensitive: true },
          ],
        });
        expect(restored.providerInstances[secondId]?.enabled).toBe(committed ? false : undefined);
        expect(restored.defaultModelSelection).toEqual({ instanceId, model: "fixture-model" });
        const persisted = yield* fs.readFileString(config.settingsPath);
        expect(persisted).not.toContain(firstSecret);
        expect(persisted).not.toContain(nextSecret);
      }).pipe(Effect.provide(T3AgentDeltaFile.layerConfig.pipe(Layer.provideMerge(layerSettings))));
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-recovery-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);
