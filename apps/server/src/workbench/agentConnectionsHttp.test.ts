import { HttpRouter, HttpServer } from "effect/http";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { createT3AgentConnections } from "./t3AgentConnections.ts";
import { createAgentConnectionRoutes } from "../../../../packages/workbench-adapters/src/http/agents/AgentConnectionRoutes.ts";
import {
  fakeProbe,
  inMemoryStore,
} from "../../../../packages/workbench-core/test/agents/fixtures.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { layerAgentConnectionRoutes } from "./agentConnectionsHttp.ts";

const fakeEnvironmentAuth = (scopes: string[] | null) =>
  Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
    authenticateHttpRequest: () =>
      scopes === null
        ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}))
        : Effect.succeed({
            sessionId: "session-test",
            userId: "user-test",
            scopes,
          }),
  } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);

const handler = (
  scopes: string[] | null = [
    AuthOrchestrationOperateScope,
    AuthProvidersManageScope,
    AuthSettingsWriteScope,
  ],
  store = inMemoryStore(),
) =>
  HttpRouter.toWebHandler(
    layerAgentConnectionRoutes(
      createAgentConnectionRoutes(createT3AgentConnections({ store, probe: fakeProbe() })),
    ).pipe(
      Layer.provideMerge(fakeEnvironmentAuth(scopes)),
      Layer.provideMerge(HttpServer.layerServices),
    ),
    { disableLogger: true },
  );

const call = async (method: string, path: string, body?: unknown, scopes?: string[] | null) => {
  const app = handler(scopes);
  try {
    const response = await app.handler(
      new Request(`http://localhost${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      }),
    );
    const text = await response.text();
    return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null };
  } finally {
    await app.dispose();
  }
};

describe("agent connections HTTP mount", () => {
  it("rejects anonymous reads and writes", async () => {
    expect((await call("GET", "/api/workbench/agents", undefined, null)).status).toBe(401);
    expect(
      (await call("POST", "/api/workbench/agents/pi-local/default", undefined, null)).status,
    ).toBe(401);
  });

  it("serializes complete read-modify-write operations without losing concurrent edits", async () => {
    const backing = inMemoryStore();
    const store = { ...backing, load: async () => structuredClone(await backing.load()) };
    const app = handler(undefined, store);
    try {
      const responses = await Promise.all(
        ["model-a", "model-b"].map((modelId) =>
          app.handler(
            new Request("http://localhost/api/workbench/agents/codex-local/models", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ modelId }),
            }),
          ),
        ),
      );
      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      const response = await app.handler(new Request("http://localhost/api/workbench/agents"));
      const body = await response.json();
      expect(body).toMatchObject({
        instances: expect.arrayContaining([
          expect.objectContaining({
            instanceId: "codex-local",
            models: expect.arrayContaining([
              expect.objectContaining({ id: "model-a" }),
              expect.objectContaining({ id: "model-b" }),
            ]),
          }),
        ]),
      });
    } finally {
      await app.dispose();
    }
  });

  it("returns a sanitized internal error when persistence fails", async () => {
    const backing = inMemoryStore();
    const app = handler(undefined, {
      ...backing,
      load: async () => {
        throw new Error("synthetic-private-credential");
      },
    });
    try {
      const response = await app.handler(new Request("http://localhost/api/workbench/agents"));
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain("synthetic-private-credential");
    } finally {
      await app.dispose();
    }
  });
  it("allows operators to read but requires settings:write for every mutation", async () => {
    const scopes = [AuthOrchestrationOperateScope];
    expect((await call("GET", "/api/workbench/agents", undefined, scopes)).status).toBe(200);
    for (const [method, path, body] of [
      ["PATCH", "/api/workbench/agents/pi-local", { launch: {}, envVars: [] }],
      ["POST", "/api/workbench/agents/pi-local/default", undefined],
      ["POST", "/api/workbench/agents/pi-local/enabled", { enabled: false }],
      ["POST", "/api/workbench/agents/pi-local/check", {}],
      ["POST", "/api/workbench/agents/pi-local/models", { modelId: "custom" }],
      ["PATCH", "/api/workbench/agents/pi-local/models/custom", { favorite: true }],
    ] as const) {
      expect(await call(method, path, body, [AuthSettingsWriteScope])).toMatchObject({
        status: 403,
        body: { requiredPermission: AuthProvidersManageScope },
      });
      expect(await call(method, path, body, scopes)).toMatchObject({
        status: 403,
        body: { requiredPermission: AuthSettingsWriteScope },
      });
    }
  });
  it("serves the redacted snapshot under the /api prefix", async () => {
    const response = await call("GET", "/api/workbench/agents");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ totalCount: 3, availableCount: 2 });
    expect(JSON.stringify(response.body)).not.toContain("sk-placeholder");
  });

  it("dispatches mutations to the service through the mount", async () => {
    expect((await call("POST", "/api/workbench/agents/claude-local/default")).status).toBe(200);
    expect(
      await call("POST", "/api/workbench/agents/pi-local/enabled", { enabled: false }),
    ).toMatchObject({ status: 200, body: { impact: { blocksNewDispatch: true } } });
    expect(
      (
        await call("PATCH", "/api/workbench/agents/claude-local/models/claude-opus", {
          favorite: true,
        })
      ).status,
    ).toBe(200);
    expect(await call("POST", "/api/workbench/agents/pi-local/check", {})).toMatchObject({
      status: 200,
      body: { status: "available", evaluatedOrigin: "saved" },
    });
  });

  it("maps domain and request errors to their contracts", async () => {
    expect(await call("POST", "/api/workbench/agents/nope/default")).toMatchObject({
      status: 404,
      body: { error: { code: "instance_not_found" } },
    });
    expect(await call("POST", "/api/workbench/agents/pi-local/enabled", {})).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_request", field: "enabled" } },
    });
    expect((await call("GET", "/api/workbench/agents/x/unknown")).status).toBe(404);
  });
});
