import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as DatabaseMigrationProgress from "./persistence/DatabaseMigrationProgress.ts";
import * as Effect from "effect/Effect";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Console from "effect/Console";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { MigrationError } from "effect/sql/Migrator";
import { isSqlError } from "effect/sql/SqlError";
import { V2DatabaseImportError } from "./persistence/initializeV2Database.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as FileSystem from "effect/FileSystem";
import * as EffectWorker from "./orchestration-v2/EffectWorker.ts";
import * as ProviderRuntimeRecovery from "./orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as MilestoneHub from "./milestones/MilestoneHub.ts";
import {
  FetchHttpClient,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as ServerConfig from "./config.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as ResetCreditCoordinator from "./provider/resetCreditCoordinator.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import * as ProviderHostLive from "./provider/ProviderHostLive.ts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as SecretResolver from "./secrets/SecretResolver.ts";
import * as ProviderInstanceRegistryHydration from "./provider/ProviderInstanceRegistryHydration.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PeerMcpClient from "./peer/PeerMcpClient.ts";
import * as McpSessionRegistry from "./mcp/McpSessionRegistry.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as CodexManagedTokenBroker from "./provider/CodexManagedTokenBroker.ts";
import * as RuntimeLayer from "./orchestration-v2/runtimeLayer.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as LegacyV1ThreadImporter from "./orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as AgentScopeLive from "./process/agentScope.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as AuthHttp from "./auth/http.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as LocalWorkbenchUser from "./workbench/LocalWorkbenchUser.ts";
import * as ServerHttp from "./http.ts";
import { guardHttpResponseWriteErrors } from "./httpResponseErrorGuard.ts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Attach response guards before Effect wraps the Node server.
import * as NodeHttp from "node:http";
import {
  HTTP_ROUTER_CONFIG,
  HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS,
  layerPlatformServices,
  layerWorkbenchRoutes,
  layerServerSettings,
  layerBackground,
  layerPersistence,
  layerSourceControlProviderRegistry,
  layerRepositoryIdentityResolver,
  layerVcs,
  layerPortScanner,
  layerTerminal,
  layerWorkspace,
  layerProjectFaviconResolver,
  layerServerEnvironment,
  layerAuth,
  withOrchestrationDependencies,
} from "./serverRuntimeLayers.ts";

const isV2DatabaseImportError = Schema.is(V2DatabaseImportError);

const layerWorkbenchExecution = withOrchestrationDependencies(RuntimeLayer.layerWorkbench)
  .pipe(
    Layer.provideMerge(MilestoneHub.layer),
    Layer.provideMerge(RuntimeLayer.layerEventInfrastructure),
    Layer.provideMerge(SecretCheck.layer),
    Layer.provideMerge(SecretResolver.layer),
    Layer.provideMerge(layerServerSettings),
    Layer.provideMerge(layerSourceControlProviderRegistry),
    Layer.provideMerge(layerVcs),
    Layer.provideMerge(layerPersistence),
    Layer.provideMerge(ProviderRegistry.layer),
    Layer.provideMerge(
      ProviderInstanceRegistryHydration.layerWithBlockedDrivers((driver) =>
        driver === "pi" || driver === "codex" || driver === "claudeAgent"
          ? undefined
          : "Agent Workbench supports only Pi, Codex, and Claude Code.",
      ),
    ),
    Layer.provideMerge(ProviderInstallationGate.layer),
    Layer.provideMerge(layerPortScanner),
  )
  .pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        AntigravityInstallation.AntigravityInstallation.layer,
        CodexInstallation.CodexInstallation.layer,
      ),
    ),
    Layer.provideMerge(
      AcpRegistrySupport.layerFromHost.pipe(Layer.provide(ProviderHostLive.layer)),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        ModelManifest.layerModelCatalog.pipe(Layer.provideMerge(ModelManifest.layer)),
        ResetCreditCoordinator.layer,
        ProviderLatestVersions.layer,
        McpProviderSessions.layer,
      ),
    ),
    Layer.provideMerge(
      OpenCodeRuntime.layer.pipe(
        Layer.provide(
          Layer.unwrap(
            Effect.map(ServerConfig.ServerConfig, ({ stateDir }) =>
              OpenCodeServerLedger.layer({ stateDir }),
            ),
          ),
        ),
      ),
    ),
    Layer.provideMerge(CodexManagedTokenBroker.layer),
    Layer.provideMerge(layerAuth),
    Layer.provideMerge(ThreadViewers.layer),
    Layer.provideMerge(ExternalLauncher.layer),
    Layer.provideMerge(McpSessionRegistry.layer.pipe(Layer.provide(layerServerEnvironment))),
    Layer.provideMerge(PeerMcpClient.layer.pipe(Layer.provide(PeerLinks.layer))),
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(
      Layer.succeed(
        ProviderEventLoggers.ProviderEventLoggers,
        ProviderEventLoggers.NoOpProviderEventLoggers,
      ),
    ),
    Layer.provideMerge(layerTerminal),
    Layer.provideMerge(UsageLimitSources.layer),
    Layer.provideMerge(layerWorkspace),
  )
  .pipe(
    Layer.provideMerge(layerBackground),
    Layer.provideMerge(layerProjectFaviconResolver),
    Layer.provideMerge(layerRepositoryIdentityResolver),
    Layer.provideMerge(layerServerEnvironment),
    Layer.provideMerge(layerServerSettings),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(
      Layer.succeed(AnalyticsService.AnalyticsService, {
        record: Effect.fnUntraced(function* () {
          return yield* Effect.succeed(false);
        }),
        flush: Effect.void,
        recordOwners: Effect.fnUntraced(function* () {
          yield* Effect.void;
        }),
      }),
    ),
  );

const layerWorkbenchStartup = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const legacy = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
    yield* settings.start;
    yield* legacy.reconcileShells;
    yield* recovery.recover;
    yield* legacy.importPendingTranscripts.pipe(
      Effect.ignoreCause({ log: true }),
      Effect.forkScoped,
    );
    yield* Effect.addFinalizer(() =>
      recovery.prepareForShutdown.pipe(
        Effect.ensuring(sessions.shutdown),
        Effect.andThen(recovery.reconcile("shutdown")),
        Effect.ignoreCause({ log: true }),
      ),
    );
    yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
  }),
);

const layerWorkbenchOrigin = HttpRouter.middleware(
  (httpEffect) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
      const { host, origin } = request.headers;
      return host &&
        /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) &&
        (origin === undefined || origin === `http://${host}`)
        ? httpEffect
        : Effect.succeed(HttpServerResponse.empty({ status: 403 }));
    }),
  { global: true },
);

export const runWorkbench = Effect.fn("Workbench.run")(function* (checkInstall: boolean) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .writeFileString(config.settingsPath, '{"workflowsEnabled":true}\n', {
      flag: "wx",
      mode: 0o600,
    })
    .pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.void,
      ),
    );

  const routes = HttpRouter.serve(
    Layer.mergeAll(
      layerWorkbenchRoutes,
      ServerHttp.layerWorkbenchStaticRoutes,
      AuthHttp.layerWorkbenchBrowserAuth.pipe(Layer.provide(ServerHttp.layerApiBodyLimit)),
    ).pipe(Layer.provide(Layer.merge(ServerHttp.layerHttpCompression, layerWorkbenchOrigin))),
    { disableLogger: true, routerConfig: HTTP_ROUTER_CONFIG },
  );
  const layerListener = NodeHttpServer.layer(
    () => guardHttpResponseWriteErrors(NodeHttp.createServer()),
    {
      host: "127.0.0.1",
      port: config.port,
      gracefulShutdownTimeout: HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS,
    },
  );
  const runtime = yield* Layer.build(
    routes.pipe(
      ServerHttp.withRootRequestSpans,
      Layer.provideMerge(layerWorkbenchStartup),
      Layer.provideMerge(layerWorkbenchExecution),
      Layer.provideMerge(layerListener),
      Layer.provide(DatabaseMigrationProgress.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(VcsProcess.layer),
      Layer.provide(AgentScopeLive.layer),
      Layer.provide(layerPlatformServices),
      Layer.provide(FeatureFlags.layer),
      Layer.provide(Layer.succeed(ProviderSessionManager.ProviderMcpEnabled, false)),
      Layer.provide(ProcessRunner.layer),
      Layer.provide(LocalWorkbenchUser.layer),
    ),
  ).pipe(
    Effect.tapError((error) =>
      error instanceof MigrationError || isV2DatabaseImportError(error) || isSqlError(error)
        ? Console.error(
            "Workbench could not open or migrate its data. Start the previous version with the pre-upgrade backup in a separate --base-dir.",
          )
        : Effect.void,
    ),
  );
  if (checkInstall) return;
  yield* Effect.gen(function* () {
    const { address } = yield* HttpServer.HttpServer;
    if (!("port" in address)) return yield* Effect.die("Workbench requires a TCP listener");
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const url = yield* auth.issueStartupPairingUrl(`http://127.0.0.1:${address.port}`);
    yield* Console.log(`Workbench pairing URL: ${url}`);
    if (!config.noBrowser) {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      yield* launcher.launchBrowser(url).pipe(
        Effect.catch(() =>
          Effect.logWarning("Could not open the browser. Open the pairing URL above."),
        ),
        Effect.withTracerEnabled(false),
      );
    }
  }).pipe(Effect.provideContext(runtime));
  return yield* Effect.never;
}, Effect.scoped);
