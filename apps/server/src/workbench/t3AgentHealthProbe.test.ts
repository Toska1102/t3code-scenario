import { describe, expect, it } from "vite-plus/test";
import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { createT3AgentHealthProbe } from "./t3AgentHealthProbe.ts";
import { createT3AgentConnections } from "./t3AgentConnections.ts";
import {
  createAgentConnectionRoutes,
  createAgentConnectionsGateway,
  handleAgentConnectionRequest,
} from "../../../../packages/workbench-adapters/src/http/agents/AgentConnectionRoutes.ts";
import {
  availableInstance,
  inMemoryStore,
} from "../../../../packages/workbench-core/test/agents/fixtures.ts";

const snapshot = (overrides: Partial<ServerProvider>): ServerProvider =>
  ({
    instanceId: "codex",
    driver: "codex",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-27T00:00:00.000Z",
    models: [],
    ...overrides,
  }) as ServerProvider;

const fixedNow = () => "2026-11-27T10:00:00.000Z";

describe("T3 agent health probe", () => {
  it.each([
    { launch: { executable: "/nonexistent/draft-codex" }, envVars: [] },
    { launch: {}, envVars: [{ name: "API_KEY", value: "invalid-draft-key", secret: true }] },
  ])("rejects unsupported draft checks instead of reporting saved health: %j", async (draft) => {
    const routes = createAgentConnectionRoutes(
      createT3AgentConnections({
        store: inMemoryStore([availableInstance("codex", "codex")]),
        probe: createT3AgentHealthProbe({ nowIso: fixedNow, refresh: async () => snapshot({}) }),
      }),
    );
    const gateway = createAgentConnectionsGateway((request) =>
      handleAgentConnectionRequest(routes, request),
    );
    expect(await gateway.checkConnection("codex")).toMatchObject({
      status: "available",
      evaluatedOrigin: "saved",
    });
    const before = await gateway.getSnapshot();

    await expect(gateway.checkConnection("codex", { draft })).rejects.toMatchObject({
      code: "draft_probe_unsupported",
    });
    expect(await gateway.getSnapshot()).toEqual(before);
  });

  it("checks the requested instance instead of the driver's default instance", async () => {
    const requested: string[] = [];
    const probe = createT3AgentHealthProbe({
      refresh: async (instanceId) => {
        requested.push(instanceId);
        return snapshot({ instanceId: ProviderInstanceId.make(instanceId) });
      },
    });
    await probe.probe({
      instanceId: "codex-work",
      origin: "saved",
      provider: "codex",
      launch: {},
      envVars: [],
    });
    expect(requested).toEqual(["codex-work"]);
  });
  it("reports available with the models the registry discovered", async () => {
    const probe = createT3AgentHealthProbe({
      nowIso: fixedNow,
      refresh: async () =>
        snapshot({
          checkedAt: fixedNow(),
          modelDiscoveryCompleted: true,
          version: "1.2.3",
          models: [
            {
              slug: "gpt-5.2",
              name: "GPT-5.2",
              isCustom: false,
              reportedByProvider: true,
              capabilities: null,
            },
            { slug: "local-only", name: "Configured only", isCustom: true, capabilities: null },
            { slug: "bundled-only", name: "Bundled only", isCustom: false, capabilities: null },
          ],
        }),
    });

    const result = await probe.probe({
      instanceId: "codex",
      origin: "saved",
      provider: "codex",
      launch: {},
      envVars: [],
    });
    expect(result).toEqual({
      checkedAt: "2026-11-27T10:00:00.000Z",
      status: "available",
      message: "CLI 和认证已就绪。",
      version: "1.2.3",
      modelsDiscovered: ["gpt-5.2"],
    });
  });

  it("maps unauthenticated auth state and a missing install to distinct statuses", async () => {
    const probe = createT3AgentHealthProbe({
      nowIso: fixedNow,
      refresh: async (instanceId) =>
        instanceId === "codex"
          ? snapshot({ auth: { status: "unauthenticated", label: "user@example.com" } })
          : snapshot({
              instanceId: ProviderInstanceId.make(instanceId),
              installed: false,
              message: "synthetic-private-diagnostic",
            }),
    });

    const unauthenticated = await probe.probe({
      instanceId: "codex",
      origin: "saved",
      provider: "codex",
      launch: {},
      envVars: [],
    });
    expect(unauthenticated.status).toBe("unauthenticated");
    expect(unauthenticated.message).not.toContain("user@example.com");

    const missing = await probe.probe({
      instanceId: "pi",
      origin: "saved",
      provider: "pi",
      launch: {},
      envVars: [],
    });
    expect(missing.status).toBe("not_found");
    expect(missing.message).not.toContain("synthetic-private-diagnostic");
  });

  it("maps a stalled refresh onto the timeout status instead of hanging the dialog", async () => {
    const probe = createT3AgentHealthProbe({
      nowIso: fixedNow,
      timeoutMs: 10,
      refresh: () => new Promise<ServerProvider>(() => {}),
    });

    const result = await probe.probe({
      instanceId: "codex",
      origin: "saved",
      provider: "codex",
      launch: {},
      envVars: [],
    });
    expect(result).toMatchObject({ status: "timeout", message: "连接检查超时，请稍后重试。" });
  });

  it("distinguishes a registry failure from a timeout without returning its diagnostic", async () => {
    const probe = createT3AgentHealthProbe({
      nowIso: fixedNow,
      refresh: async () => {
        throw new Error("registry crashed");
      },
    });
    const result = await probe.probe({
      instanceId: "pi",
      origin: "saved",
      provider: "pi",
      launch: {},
      envVars: [],
    });
    expect(result.status).toBe("unavailable");
    expect(result.message).not.toContain("registry crashed");
  });
});
