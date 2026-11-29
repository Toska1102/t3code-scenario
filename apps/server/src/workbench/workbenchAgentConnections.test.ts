import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentHttpApi,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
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
import { layerWorkbenchAgentConnections } from "./workbenchAgentConnections.ts";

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
