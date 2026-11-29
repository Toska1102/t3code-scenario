import { describe, expect, it } from "vite-plus/test";
import type { ProviderInstanceConfig, ServerProvider } from "@t3tools/contracts";
import type { AgentInstance } from "../../../../packages/workbench-core/src/agents/domain/AgentAvailability.ts";
import {
  createT3AgentInstanceStore,
  emptyWorkbenchAgentDeltas,
  type T3AgentDeltaFilePort,
  type T3AgentSecretsPort,
  type T3AgentSettingsPort,
  type WorkbenchAgentDeltas,
} from "./t3AgentInstanceStore.ts";

// Isolated fixtures: synthetic snapshots and settings, placeholder secrets.
// Nothing here touches the live install or real credentials.

const snapshot = (overrides: { instanceId: string; driver: string } & Record<string, unknown>) =>
  ({
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-27T00:00:00.000Z",
    models: [],
    ...overrides,
  }) as ServerProvider;

export function settingsFixture(
  instances: Record<string, ProviderInstanceConfig> = {},
): T3AgentSettingsPort & { configs(): Record<string, ProviderInstanceConfig> } {
  const current = { ...instances };
  return {
    async getProviderInstance(instanceId) {
      return current[instanceId];
    },
    async updateProviderInstanceConfigs(edits) {
      for (const edit of edits) current[edit.instanceId] = edit.config;
    },
    configs: () => current,
  };
}

export function secretsFixture(
  stored: Record<string, string> = {},
): T3AgentSecretsPort & { store(): Record<string, string> } {
  const values = { ...stored };
  return {
    async readStored(name) {
      return values[name];
    },
    async writeStored(name, value) {
      values[name] = value;
    },
    async resolveReference(reference) {
      return values[`ref:${reference.provider}:${reference.reference}`];
    },
    store: () => values,
  };
}

export function deltasFixture(initial: WorkbenchAgentDeltas = emptyWorkbenchAgentDeltas()) {
  let state = initial;
  const port: T3AgentDeltaFilePort = {
    read: async () => state,
    write: async (next) => {
      state = next;
    },
  };
  return Object.assign(port, { current: () => state });
}

function boardSnapshots(): ServerProvider[] {
  return [
    snapshot({
      instanceId: "pi",
      driver: "pi",
      auth: { status: "unauthenticated" },
      displayName: "Pi",
    }),
    snapshot({
      instanceId: "codex",
      driver: "codex",
      version: "0.44.0",
      displayName: "Codex",
      models: [
        { slug: "gpt-5.2", name: "GPT-5.2", isCustom: false, isDefault: true, capabilities: null },
        { slug: "gpt-5.2-mini", name: "GPT-5.2 mini", isCustom: false, capabilities: null },
      ],
    }),
    snapshot({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      installedVersion: "2.1.332",
      auth: {
        status: "authenticated",
        label: "work@example.com",
        endpoint: "https://api.example.com",
      },
      models: [{ slug: "claude-sonnet", name: "Claude Sonnet", isCustom: false, isDefault: true }],
    }),
    // Other drivers never surface as Agent instances.
    snapshot({ instanceId: "grok", driver: "grok", auth: { status: "authenticated" } }),
  ];
}

function createDeps(overrides: Partial<Parameters<typeof createT3AgentInstanceStore>[0]> = {}) {
  const settings = overrides.settings ?? settingsFixture();
  return {
    settings,
    ...overrides,
    deltas: overrides.deltas ?? deltasFixture(),
    secrets: overrides.secrets ?? secretsFixture(),
    snapshots: overrides.snapshots ?? (async () => boardSnapshots()),
  };
}

describe("T3 agent instance store", () => {
  it("derives instances from registry snapshots with true auth and install state", async () => {
    const store = createT3AgentInstanceStore(createDeps());

    const instances = await store.load();
    expect(instances.map((instance) => instance.instanceId)).toEqual([
      "pi",
      "codex",
      "claudeAgent",
    ]);
    expect(instances.map((instance) => instance.provider)).toEqual(["pi", "codex", "claude-code"]);
    expect(instances.map((instance) => instance.authState)).toEqual([
      "unauthenticated",
      "authenticated",
      "authenticated",
    ]);
    // The first available instance leads when nothing was promoted yet.
    expect(instances.find((instance) => instance.isDefault)?.instanceId).toBe("codex");
    // Discovered models come from the snapshot with prefs defaulted.
    expect(instances[1]!.models.map((model) => model.id)).toEqual(["gpt-5.2", "gpt-5.2-mini"]);
    expect(instances[1]!.models[0]).toMatchObject({
      source: "discovered",
      verified: true,
      enabled: true,
    });
    expect(instances[1]!.models[1]).toMatchObject({ enabled: false });
    expect(instances[2]!.sourceLabel).toContain("2.1.332");
  });

  it("reads stored launch configuration per driver", async () => {
    const store = createT3AgentInstanceStore(
      createDeps({
        settings: settingsFixture({
          claudeAgent: {
            driver: "claudeAgent" as ProviderInstanceConfig["driver"],
            config: {
              binaryPath: "/opt/tools/claude",
              homePath: "/tmp/claude-home",
              launchArgs: "--model claude-sonnet",
              autoCompactWindow: "80%",
              idleCompaction: "on",
            },
            enabled: true,
          },
        }),
      }),
    );

    const instances = await store.load();
    expect(instances[2].launch).toEqual({
      executable: "/opt/tools/claude",
      configDir: "/tmp/claude-home",
      args: "--model claude-sonnet",
      compressionThreshold: "80%",
      idleCompression: "on",
    });
  });

  it("reassembles secret env vars from the secret store and secret references", async () => {
    const secretName = (name: string) =>
      `provider-env-${Buffer.from("claudeAgent", "utf8").toString("base64url")}-${Buffer.from(
        name,
        "utf8",
      ).toString("base64url")}`;
    const secrets = secretsFixture({
      [secretName("ANTHROPIC_API_KEY")]: "sk-placeholder",
      "ref:onepassword:Custom Endpoint Key": "ref-resolved",
    });
    const store = createT3AgentInstanceStore(
      createDeps({
        secrets,
        settings: settingsFixture({
          claudeAgent: {
            driver: "claudeAgent" as ProviderInstanceConfig["driver"],
            enabled: true,
            environment: [
              { name: "ANTHROPIC_BASE_URL", value: "https://api.example.com", sensitive: false },
              // Stored redacted: plaintext only in the secret store.
              {
                name: "ANTHROPIC_API_KEY",
                value: "••••••",
                sensitive: true,
                valueRedacted: true,
              },
              // A reference is not itself a secret; the settings service
              // hands it over as the variable's value.
              {
                name: "CUSTOM_ENDPOINT_KEY",
                value: { provider: "onepassword", reference: "Custom Endpoint Key" },
                sensitive: true,
              },
            ],
          },
        }),
      }),
    );

    const [instance] = (await store.load()).filter((entry) => entry.instanceId === "claudeAgent");
    expect(instance).toBeDefined();
    expect(instance.envVars).toEqual([
      { name: "ANTHROPIC_BASE_URL", value: "https://api.example.com", secret: false },
      { name: "ANTHROPIC_API_KEY", value: "sk-placeholder", secret: true },
      { name: "CUSTOM_ENDPOINT_KEY", value: "ref-resolved", secret: true },
    ]);
  });

  it("persists launch edits into provider settings and dialog facts into deltas", async () => {
    const settings = settingsFixture();
    const deltas = deltasFixture();
    const store = createT3AgentInstanceStore(createDeps({ settings, deltas }));

    const instances = (await store.load()).map((instance) =>
      instance.instanceId === "codex"
        ? {
            ...instance,
            launch: { executable: "/opt/tools/codex", args: "--profile work" },
            models: [
              { ...instance.models[0], enabled: true, favorite: true },
              ...instance.models.slice(1),
              {
                id: "review-model",
                label: "review-model",
                source: "custom" as const,
                verified: false,
                enabled: true,
                favorite: false,
              },
            ],
            lastCheck: {
              checkedAt: "2026-11-27T10:00:00.000Z",
              status: "available" as const,
              message: "已就绪",
            },
          }
        : instance,
    );
    instances[1]!.enabled = false;
    instances[2]!.isDefault = true;
    instances[1]!.isDefault = false;
    await store.save(instances as AgentInstance[]);

    expect(settings.configs().codex!).toMatchObject({
      driver: "codex",
      enabled: false,
      config: { binaryPath: "/opt/tools/codex", launchArgs: "--profile work", homePath: "" },
    });
    const saved = deltas.current();
    expect(saved.defaultInstanceId).toBe("claudeAgent");
    expect(saved.customModels.codex).toEqual(["review-model"]);
    expect(saved.models.codex).toMatchObject({
      "gpt-5.2": { enabled: true, favorite: true },
      "review-model": { enabled: true },
    });
    expect(saved.lastCheck.codex).toMatchObject({ status: "available" });

    // A reload reflects the saved state instead of re-deriving defaults.
    const reloaded = await store.load();
    expect(reloaded.find((instance) => instance.instanceId === "codex")?.enabled).toBe(false);
    expect(reloaded.find((instance) => instance.isDefault)?.instanceId).toBe("claudeAgent");
    expect(reloaded.find((instance) => instance.instanceId === "codex")?.lastCheck).toMatchObject({
      status: "available",
    });
  });

  it("keeps a secret in place when the dialog stored the mask and rewrites on replacement", async () => {
    const secretName = (name: string) =>
      `provider-env-${Buffer.from("claudeAgent", "utf8").toString("base64url")}-${Buffer.from(
        name,
        "utf8",
      ).toString("base64url")}`;
    const secrets = secretsFixture({
      [secretName("ANTHROPIC_API_KEY")]: "sk-placeholder",
    });
    const settings = settingsFixture({
      claudeAgent: {
        driver: "claudeAgent" as ProviderInstanceConfig["driver"],
        enabled: true,
        environment: [
          {
            name: "ANTHROPIC_API_KEY",
            value: "••••••",
            sensitive: true,
            valueRedacted: true,
          },
        ],
      },
    });
    const store = createT3AgentInstanceStore(createDeps({ settings, secrets }));

    const [instance] = (await store.load()).filter((entry) => entry.instanceId === "claudeAgent");
    expect(instance).toBeDefined();
    // The core service resolves the dialog mask back to the stored plaintext
    // before the store saves; simulate that resolved draft here.
    const same = instance.envVars.map((envVar) => ({ ...envVar }));
    await store.save([{ ...instance, envVars: same } as AgentInstance]);
    expect(secrets.store()[secretName("ANTHROPIC_API_KEY")]).toBe("sk-placeholder");
    expect(settings.configs().claudeAgent.environment).toEqual([
      {
        name: "ANTHROPIC_API_KEY",
        value: "••••••",
        sensitive: true,
        valueRedacted: true,
      },
    ]);

    const replaced = instance.envVars.map((envVar) =>
      envVar.secret ? { ...envVar, value: "sk-replaced" } : envVar,
    );
    await store.save([{ ...instance, envVars: replaced } as AgentInstance]);
    expect(secrets.store()[secretName("ANTHROPIC_API_KEY")]).toBe("sk-replaced");
    expect(settings.configs().claudeAgent.environment).toEqual([
      { name: "ANTHROPIC_API_KEY", value: "", sensitive: true, valueRedacted: true },
    ]);
  });
});
