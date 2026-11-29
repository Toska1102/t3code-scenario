import { describe, expect, it } from "vite-plus/test";
import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { createT3AgentHealthProbe } from "./t3AgentHealthProbe.ts";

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
  it("checks the requested instance instead of the driver's default instance", async () => {
    const requested: string[] = [];
    const probe = createT3AgentHealthProbe({
      refresh: async (instanceId) => {
        requested.push(instanceId);
        return snapshot({ instanceId: ProviderInstanceId.make(instanceId) });
      },
    });
    await probe.probe({ instanceId: "codex-work", provider: "codex", launch: {}, envVars: [] });
    expect(requested).toEqual(["codex-work"]);
  });
  it("reports available with the models the registry discovered", async () => {
    const probe = createT3AgentHealthProbe({
      nowIso: fixedNow,
      refresh: async () =>
        snapshot({
          models: [
            { slug: "gpt-5.2", name: "GPT-5.2", isCustom: false, capabilities: null },
            { slug: "gpt-5.2-mini", name: "GPT-5.2 mini", isCustom: false, capabilities: null },
          ],
        }),
    });

    const result = await probe.probe({
      instanceId: "codex",
      provider: "codex",
      launch: {},
      envVars: [],
    });
    expect(result).toEqual({
      checkedAt: "2026-11-27T10:00:00.000Z",
      status: "available",
      message: "已就绪，可以用于新任务。",
      modelsDiscovered: ["gpt-5.2", "gpt-5.2-mini"],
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
      provider: "codex",
      launch: {},
      envVars: [],
    });
    expect(unauthenticated.status).toBe("unauthenticated");
    expect(unauthenticated.message).not.toContain("user@example.com");

    const missing = await probe.probe({
      instanceId: "pi",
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
      provider: "codex",
      launch: {},
      envVars: [],
    });
    expect(result).toMatchObject({ status: "timeout", message: "连接检查超时，请稍后重试。" });
  });

  it("maps a registry failure onto the timeout status instead of throwing", async () => {
    const probe = createT3AgentHealthProbe({
      nowIso: fixedNow,
      refresh: async () => {
        throw new Error("registry crashed");
      },
    });
    const result = await probe.probe({
      instanceId: "pi",
      provider: "pi",
      launch: {},
      envVars: [],
    });
    expect(result.status).toBe("timeout");
  });
});
