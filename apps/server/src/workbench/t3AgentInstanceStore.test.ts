import { describe, expect, it, vi } from "vite-plus/test";
import {
  ClaudeSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { createT3AgentConnections } from "./t3AgentConnections.ts";
import type { AgentInstance } from "../../../../packages/workbench-core/src/agents/domain/AgentAvailability.ts";
import {
  createT3AgentInstanceStore,
  emptyWorkbenchAgentDeltas,
  type T3AgentDeltaFilePort,
  type T3AgentSecretsPort,
  type T3AgentSettingsPort,
  type WorkbenchAgentDeltas,
} from "./t3AgentInstanceStore.ts";

const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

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
    slashCommands: [],
    skills: [],
    ...overrides,
    instanceId: ProviderInstanceId.make(overrides.instanceId),
    driver: ProviderDriverKind.make(overrides.driver),
  }) as ServerProvider;

export function settingsFixture(
  instances: Record<string, ProviderInstanceConfig> = {},
  deltaFile?: T3AgentDeltaFilePort,
): T3AgentSettingsPort & { configs(): Record<string, ProviderInstanceConfig> } {
  const current = { ...instances };
  return {
    async getProviderInstance(instanceId) {
      return current[instanceId];
    },
    async updateProviderInstanceConfigs(edits, deltas) {
      const next: Record<string, ProviderInstanceConfig> = {};
      for (const { instanceId, update } of edits)
        next[instanceId] = await update(current[instanceId]);
      await deltaFile?.write(deltas);
      Object.assign(current, next);
    },
    configs: () => current,
  };
}

export function secretsFixture(stored: Record<string, string> = {}): T3AgentSecretsPort & {
  store(): Record<string, string>;
  writeStored(name: string, value: string): Promise<void>;
} {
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
  const deltas = overrides.deltas ?? deltasFixture();
  return {
    settings: overrides.settings ?? settingsFixture({}, deltas),
    ...overrides,
    deltas,
    secrets: overrides.secrets ?? secretsFixture(),
    snapshots: overrides.snapshots ?? (async () => boardSnapshots()),
  };
}

describe("T3 agent instance store", () => {
  it("clears Claude idle compression back to the inherited setting after save and reload", async () => {
    const settings = settingsFixture({
      claudeAgent: {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { idleCompaction: "off" },
      },
    });
    const service = createT3AgentConnections({
      store: createT3AgentInstanceStore(createDeps({ settings })),
    });
    const instance = (await service.getSnapshot()).instances.find(
      (entry) => entry.instanceId === "claudeAgent",
    )!;

    await service.saveInstance(instance.instanceId, {
      launch: { ...instance.launch, idleCompression: "" },
      envVars: instance.envVars,
    });

    const persisted = await settings.getProviderInstance(instance.instanceId);
    expect(decodeClaudeSettings(persisted!.config).idleCompaction).toBe("default");
    const reloaded = (await service.getSnapshot()).instances.find(
      (entry) => entry.instanceId === instance.instanceId,
    )!;
    expect(reloaded.launch.idleCompression).toBeUndefined();
  });

  it.each([{ idleCompression: "invalid" }, { compressionThreshold: "80%" }])(
    "rejects invalid Claude launch settings before any persistence: %j",
    async (launch) => {
      const settings = settingsFixture({
        claudeAgent: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { idleCompaction: "off" },
        },
      });
      const deltas = deltasFixture();
      const service = createT3AgentConnections({
        store: createT3AgentInstanceStore(createDeps({ settings, deltas })),
      });
      const before = await service.getSnapshot();
      const instance = before.instances.find((entry) => entry.instanceId === "claudeAgent")!;

      await expect(
        service.saveInstance(instance.instanceId, {
          launch: { ...instance.launch, ...launch },
          envVars: instance.envVars,
        }),
      ).rejects.toMatchObject({ code: "invalid_launch_config", field: "launch" });
      expect(await service.getSnapshot()).toEqual(before);
      expect(deltas.current()).toEqual(emptyWorkbenchAgentDeltas());
    },
  );

  it("moves a masked external-secret reference without converting it into a literal", async () => {
    const reference = { provider: SecretProviderId.make("vault"), reference: "key" };
    const settings = settingsFixture({
      codex: {
        driver: ProviderDriverKind.make("codex"),
        environment: [{ name: "BEFORE", value: reference, sensitive: true }],
      },
    });
    const service = createT3AgentConnections({
      store: createT3AgentInstanceStore(createDeps({ settings })),
    });
    const before = (await service.getSnapshot()).instances.find(
      (instance) => instance.instanceId === "codex",
    )!;
    const after = await service.saveInstance("codex", {
      launch: before.launch,
      envVars: [{ ...before.envVars[0]!, name: "AFTER", previousName: "BEFORE" }],
    });
    expect(settings.configs().codex?.environment).toEqual([
      { name: "AFTER", value: reference, sensitive: true },
    ]);
    expect(after.instances.find((instance) => instance.instanceId === "codex")?.envVars).toEqual([
      { name: "AFTER", value: "••••••••", secret: true },
    ]);
  });

  it("keeps redacted and reference credentials secret even with an inconsistent sensitive flag", async () => {
    const store = createT3AgentInstanceStore(
      createDeps({
        settings: settingsFixture({
          codex: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              { name: "ACCESS_TOKEN", value: "", sensitive: false, valueRedacted: true },
              {
                name: "CUSTOM_KEY",
                value: { provider: SecretProviderId.make("vault"), reference: "key" },
                sensitive: false,
              },
            ],
          },
        }),
        secrets: secretsFixture({ "ref:vault:key": "synthetic-reference-secret" }),
      }),
    );
    const instance = (await store.load()).find((entry) => entry.instanceId === "codex")!;
    expect(instance.envVars.map((variable) => variable.secret)).toEqual([true, true]);
  });
  it("keeps the exact custom ID and preferences when a fresh provider inventory discovers it", async () => {
    const id = "extension/vendor/model";
    const model = { slug: id, name: "Provider model name", isCustom: false, capabilities: null };
    const sibling = { ...model, slug: `${id}-preview`, reportedByProvider: true };
    let provider = snapshot({ instanceId: "pi", driver: "pi" });
    const deltas = deltasFixture();
    const deps = createDeps({ deltas, snapshots: async () => [provider] });
    const service = createT3AgentConnections({ store: createT3AgentInstanceStore(deps) });
    const added = await service.addCustomModel("pi", id);
    expect(added.instances[0]?.models).toMatchObject([
      { id, source: "custom", verified: false, enabled: false },
    ]);

    provider = { ...provider, models: [model, sibling] };
    expect((await service.getSnapshot()).instances[0]?.models[0]).toMatchObject({
      id,
      source: "custom",
      verified: false,
      enabled: false,
    });
    provider = { ...provider, models: [{ ...model, reportedByProvider: true }, sibling] };
    expect((await service.getSnapshot()).instances[0]?.models[0]?.verified).toBe(false);
    provider = { ...provider, modelDiscoveryCompleted: true };
    expect((await service.getSnapshot()).instances[0]?.models[0]).toMatchObject({
      id,
      source: "custom",
      verified: true,
      enabled: false,
    });
    await service.setModelEnabled("pi", id, true);
    await service.setModelFavorite("pi", id, true);
    expect(deltas.current().customModels.pi).toEqual([id]);

    const reloaded = createT3AgentConnections({ store: createT3AgentInstanceStore(deps) });
    const readModels = async () => (await reloaded.getSnapshot()).instances[0]?.models;
    const retained = { id, source: "custom", verified: true, enabled: true, favorite: true };
    expect(await readModels()).toMatchObject([
      retained,
      { id: sibling.slug, source: "discovered" },
    ]);
    provider = { ...provider, modelsRetained: true };
    expect((await readModels())?.[0]).toMatchObject({ ...retained, verified: false });
    provider = { ...provider, modelsRetained: false, models: [sibling] };
    expect(await readModels()).toMatchObject([
      { id: sibling.slug, source: "discovered" },
      { ...retained, verified: false },
    ]);
    provider = { ...provider, models: [sibling, { ...model, reportedByProvider: true }] };
    expect(await readModels()).toMatchObject([
      { id: sibling.slug, source: "discovered" },
      retained,
    ]);
  });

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
    expect(instances[2]!.launch).toEqual({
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
                value: {
                  provider: SecretProviderId.make("onepassword"),
                  reference: "Custom Endpoint Key",
                },
                sensitive: true,
              },
            ],
          },
        }),
      }),
    );

    const [instance] = (await store.load()).filter((entry) => entry.instanceId === "claudeAgent");
    expect(instance).toBeDefined();
    expect(instance!.envVars).toEqual([
      { name: "ANTHROPIC_BASE_URL", value: "https://api.example.com", secret: false },
      { name: "ANTHROPIC_API_KEY", value: "sk-placeholder", secret: true },
      { name: "CUSTOM_ENDPOINT_KEY", value: "ref-resolved", secret: true },
    ]);
  });

  it("persists launch edits into provider settings and dialog facts into deltas", async () => {
    const deltas = deltasFixture();
    const settings = settingsFixture({}, deltas);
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
      config: { binaryPath: "/opt/tools/codex", launchArgs: "--profile work" },
    });
    const saved = deltas.current();
    expect(saved.defaultInstanceId).toBe("claudeAgent");
    expect(saved.customModels.codex).toEqual(["review-model"]);
    expect(saved.models.codex).toMatchObject({
      "gpt-5.2": { favorite: true },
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

  it.each(["delta", "settings"] as const)(
    "does not independently rotate a secret when %s persistence fails",
    async (stage) => {
      const secretName = `provider-env-${Buffer.from("codex").toString("base64url")}-${Buffer.from("API_KEY").toString("base64url")}`;
      const secrets = secretsFixture({ [secretName]: "synthetic-before" });
      const directWrite = vi.spyOn(secrets, "writeStored");
      const deltas = deltasFixture();
      const settings = settingsFixture(
        {
          codex: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            environment: [{ name: "API_KEY", value: "", sensitive: true, valueRedacted: true }],
          },
        },
        deltas,
      );
      const failure = new Error(`synthetic ${stage} persistence failure`);
      const settingsUpdate = vi.spyOn(settings, "updateProviderInstanceConfigs");
      if (stage === "delta") vi.spyOn(deltas, "write").mockRejectedValue(failure);
      else settingsUpdate.mockRejectedValue(failure);
      const store = createT3AgentInstanceStore(createDeps({ settings, secrets, deltas }));
      const instances = await store.load();
      const instance = instances.find((entry) => entry.instanceId === "codex")!;
      instance.envVars[0]!.value = "synthetic-after";

      await expect(store.save(instances)).rejects.toThrow(failure);

      expect(secrets.store()[secretName]).toBe("synthetic-before");
      expect(directWrite).not.toHaveBeenCalled();
      expect(settings.configs().codex!.environment).toEqual([
        { name: "API_KEY", value: "", sensitive: true, valueRedacted: true },
      ]);
      if (stage === "delta") expect(deltas.current()).toEqual(emptyWorkbenchAgentDeltas());
    },
  );

  it("does not overwrite normal settings updates when saving only model deltas", async () => {
    const settings = settingsFixture({
      codex: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        environment: [{ name: "API_KEY", value: "synthetic-before", sensitive: true }],
        config: { binaryPath: "/opt/tools/codex", launchArgs: "--profile old" },
      },
    });
    const deltas = deltasFixture({
      ...emptyWorkbenchAgentDeltas(),
      models: { codex: { "temporarily-undiscovered": { enabled: false } } },
    });
    const store = createT3AgentInstanceStore(createDeps({ settings, deltas }));
    const instances = await store.load();
    const instance = instances.find((entry) => entry.instanceId === "codex")!;
    instance.models[0]!.favorite = true;
    const concurrentConfig: ProviderInstanceConfig = {
      driver: ProviderDriverKind.make("codex"),
      enabled: false,
      environment: [{ name: "API_KEY", value: "synthetic-rotated", sensitive: true }],
      config: { binaryPath: "/opt/tools/codex-new", launchArgs: "--profile new" },
    };
    settings.configs().codex = concurrentConfig;
    const settingsUpdate = vi.spyOn(settings, "updateProviderInstanceConfigs");

    await store.save(instances);

    expect(settingsUpdate).not.toHaveBeenCalled();
    expect(settings.configs()).toEqual({ codex: concurrentConfig });
    expect(deltas.current().models.codex).toEqual({
      "gpt-5.2": { favorite: true },
      "temporarily-undiscovered": { enabled: false },
    });
  });

  it("preserves concurrent unrelated settings when saving a target launch edit", async () => {
    const settings = settingsFixture({
      codex: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        displayName: "Old account",
        environment: [{ name: "API_KEY", value: "synthetic-before", sensitive: true }],
        config: {
          binaryPath: "/opt/tools/codex",
          launchArgs: "--profile work",
          homePath: "/tmp/codex-home",
        },
      },
      claudeAgent: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
    });
    const store = createT3AgentInstanceStore(createDeps({ settings }));
    const instances = await store.load();
    const instance = instances.find((entry) => entry.instanceId === "codex")!;
    instance.launch.executable = "/opt/tools/codex-new";
    const concurrentConfig: ProviderInstanceConfig = {
      ...settings.configs().codex!,
      enabled: false,
      displayName: "Rotated account",
      environment: [{ name: "API_KEY", value: "synthetic-rotated", sensitive: true }],
      config: {
        binaryPath: "/opt/tools/codex",
        launchArgs: "--profile concurrent",
        homePath: "/tmp/codex-concurrent",
      },
    };
    const otherConfig: ProviderInstanceConfig = {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: false,
      config: { binaryPath: "/opt/tools/claude-new" },
    };
    settings.configs().codex = concurrentConfig;
    settings.configs().claudeAgent = otherConfig;
    const expectedConfig = {
      ...concurrentConfig,
      config: {
        binaryPath: "/opt/tools/codex-new",
        launchArgs: "--profile concurrent",
        homePath: "/tmp/codex-concurrent",
      },
    };

    await store.save(instances);

    expect(settings.configs()).toEqual({ codex: expectedConfig, claudeAgent: otherConfig });
  });

  it("keeps masked secrets unchanged and delegates replacements to settings as sensitive plaintext", async () => {
    const secretName = (name: string) =>
      `provider-env-${Buffer.from("claudeAgent", "utf8").toString("base64url")}-${Buffer.from(
        name,
        "utf8",
      ).toString("base64url")}`;
    const secrets = secretsFixture({
      [secretName("ANTHROPIC_API_KEY")]: "sk-placeholder",
    });
    const directWrite = vi.spyOn(secrets, "writeStored");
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
    const same = instance!.envVars.map((envVar) => ({ ...envVar }));
    await store.save([{ ...instance, envVars: same } as AgentInstance]);
    expect(secrets.store()[secretName("ANTHROPIC_API_KEY")]).toBe("sk-placeholder");
    expect(settings.configs().claudeAgent!.environment).toEqual([
      {
        name: "ANTHROPIC_API_KEY",
        value: "••••••",
        sensitive: true,
        valueRedacted: true,
      },
    ]);

    const replaced = instance!.envVars.map((envVar) =>
      envVar.secret ? { ...envVar, value: "sk-replaced" } : envVar,
    );
    await store.save([{ ...instance, envVars: replaced } as AgentInstance]);
    expect(secrets.store()[secretName("ANTHROPIC_API_KEY")]).toBe("sk-placeholder");
    expect(directWrite).not.toHaveBeenCalled();
    expect(settings.configs().claudeAgent!.environment).toEqual([
      { name: "ANTHROPIC_API_KEY", value: "sk-replaced", sensitive: true },
    ]);
  });
});
