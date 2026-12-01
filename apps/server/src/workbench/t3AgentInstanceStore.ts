import {
  ClaudeSettings,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  SecretProviderId,
  type ProviderInstanceConfig,
  type SecretReference,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AgentConnectionError } from "../../../../packages/workbench-core/src/agents/application/AgentConnections.ts";
import {
  isInstanceAvailable,
  type AgentEnvVar,
  type AgentInstance,
  type AgentInstanceModel,
  type AgentLaunchConfig,
  type ConnectionCheckResult,
} from "../../../../packages/workbench-core/src/agents/domain/AgentAvailability.ts";
import type { AgentInstanceStore } from "../../../../packages/workbench-core/src/agents/application/AgentInstanceStore.ts";

/** ServerProvider drivers that surface as Agent instances in the dialog. */
const DRIVER_TO_PROVIDER = {
  pi: "pi",
  codex: "codex",
  claudeAgent: "claude-code",
} as const;

type WorkbenchDriverKind = keyof typeof DRIVER_TO_PROVIDER;

const decodeClaudeSettings = Schema.decodeOption(ClaudeSettings);

const LAUNCH_FIELDS_BY_DRIVER: Record<
  WorkbenchDriverKind,
  { [Key in keyof AgentLaunchConfig]: string }
> = {
  claudeAgent: {
    executable: "binaryPath",
    args: "launchArgs",
    configDir: "homePath",
    compressionThreshold: "autoCompactWindow",
    idleCompression: "idleCompaction",
  },
  codex: { executable: "binaryPath", args: "launchArgs", configDir: "homePath" },
  pi: { executable: "binaryPath", args: "launchArgs", configDir: "homePath" },
};

/** Workbench-only facts the provider registry does not carry, persisted as one JSON delta file. */
export interface WorkbenchAgentDeltas {
  defaultInstanceId?: string;
  /** Per-instance model overrides and the custom IDs the dialog added. */
  models: Record<string, Record<string, { enabled?: boolean; favorite?: boolean }>>;
  customModels: Record<string, string[]>;
  lastCheck: Record<string, ConnectionCheckResult>;
}

export const emptyWorkbenchAgentDeltas = (): WorkbenchAgentDeltas => ({
  models: {},
  customModels: {},
  lastCheck: {},
});

type ProviderInstanceEdit = {
  instanceId: string;
  update: (current: ProviderInstanceConfig | undefined) => Promise<ProviderInstanceConfig>;
};

/** Server-side ports the store binds to; the composition layer wires the real services. */
export interface T3AgentSettingsPort {
  getProviderInstance(instanceId: string): Promise<ProviderInstanceConfig | undefined>;
  updateProviderInstanceConfigs(
    edits: ReadonlyArray<ProviderInstanceEdit>,
    deltas: WorkbenchAgentDeltas,
  ): Promise<void>;
}

export interface T3AgentSecretsPort {
  /** Reads the server-side secret store slot named like the settings secret writer stores it. */
  readStored(name: string): Promise<string | undefined>;
  /** Resolves a secret-provider reference (for example 1Password) to its current value. */
  resolveReference(reference: SecretReference): Promise<string | undefined>;
}

export interface T3AgentDeltaFilePort {
  read(): Promise<WorkbenchAgentDeltas>;
  write(deltas: WorkbenchAgentDeltas): Promise<void>;
}

export interface T3AgentInstanceStoreDeps {
  /** Provider registry snapshots: install state, auth status and discovered models. */
  snapshots(): Promise<ReadonlyArray<ServerProvider>>;
  settings: T3AgentSettingsPort;
  secrets: T3AgentSecretsPort;
  deltas: T3AgentDeltaFilePort;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

const envSecretName = (instanceId: string, name: string) =>
  `provider-env-${Buffer.from(instanceId, "utf8").toString("base64url")}-${Buffer.from(
    name,
    "utf8",
  ).toString("base64url")}`;

const driverOf = (snapshot: ServerProvider): WorkbenchDriverKind | undefined =>
  snapshot.driver in DRIVER_TO_PROVIDER ? (snapshot.driver as WorkbenchDriverKind) : undefined;

type StoredEnvVariable = NonNullable<ProviderInstanceConfig["environment"]>[number];

const asReference = (value: unknown): SecretReference | undefined =>
  isRecord(value) && typeof value.provider === "string" && typeof value.reference === "string"
    ? { provider: SecretProviderId.make(value.provider), reference: value.reference }
    : undefined;

function readStoredEnvValue(
  instanceId: string,
  variable: StoredEnvVariable,
  secrets: T3AgentSecretsPort,
): Promise<string> {
  // A secret-provider reference is not itself a secret; the settings service
  // hands it to us as the variable's value.
  const reference = typeof variable.value === "string" ? undefined : asReference(variable.value);
  if (reference) {
    return secrets.resolveReference(reference).then((value) => value ?? "");
  }
  if (variable.valueRedacted === true) {
    return secrets
      .readStored(envSecretName(instanceId, String(variable.name)))
      .then((value) => value ?? "");
  }
  return Promise.resolve(typeof variable.value === "string" ? variable.value : "");
}

function launchFromConfig(driver: WorkbenchDriverKind, config: unknown): AgentLaunchConfig {
  const fields = asRecord(config);
  const mapping = LAUNCH_FIELDS_BY_DRIVER[driver];
  const launch: AgentLaunchConfig = {};
  for (const [launchKey, configKey] of Object.entries(mapping)) {
    const value = fields[configKey];
    if (typeof value === "string" && value.trim())
      launch[launchKey as keyof AgentLaunchConfig] = value;
  }
  return launch;
}

function launchToConfig(
  driver: WorkbenchDriverKind,
  current: unknown,
  launch: AgentLaunchConfig,
  baseline: AgentLaunchConfig,
): Record<string, unknown> {
  const next = { ...asRecord(current) };
  const mapping = LAUNCH_FIELDS_BY_DRIVER[driver];
  for (const [launchKey, configKey] of Object.entries(mapping)) {
    const value = launch[launchKey as keyof AgentLaunchConfig];
    if (value === baseline[launchKey as keyof AgentLaunchConfig]) continue;
    if (typeof value === "string" && value.trim()) next[configKey] = value;
    else delete next[configKey];
  }
  if (driver === "claudeAgent" && Option.isNone(decodeClaudeSettings(next))) {
    throw new AgentConnectionError("invalid_launch_config", "launch");
  }
  return next;
}

async function mergeEnvironment(
  instanceId: string,
  current: ReadonlyArray<StoredEnvVariable>,
  draft: AgentEnvVar[],
  baseline: AgentEnvVar[],
  secrets: T3AgentSecretsPort,
): Promise<StoredEnvVariable[]> {
  const storedByName = new Map(current.map((variable) => [variable.name, variable]));
  const baselineByName = new Map(baseline.map((variable) => [variable.name, variable]));
  const draftNames = new Set(draft.map((variable) => variable.name));
  const environment: StoredEnvVariable[] = [];
  for (const { name, value, secret, previousName } of draft) {
    const stored = storedByName.get(name);
    if (previousName !== undefined) {
      const source = storedByName.get(previousName);
      if (!source || stored) throw new AgentConnectionError("invalid_env_var", name);
      const reference = asReference(source.value);
      if (reference) {
        environment.push({ name, value: reference, sensitive: true });
        continue;
      }
      const renamedValue = await readStoredEnvValue(instanceId, source, secrets);
      if (source.valueRedacted && renamedValue.length === 0) {
        throw new AgentConnectionError("invalid_env_var", name);
      }
      environment.push({ name, value: renamedValue, sensitive: true });
      continue;
    }
    const previous = baselineByName.get(name);
    if (previous?.value === value && previous.secret === secret) {
      if (stored) environment.push(stored);
      continue;
    }
    environment.push({ name, value, sensitive: secret });
  }
  return environment.concat(
    current.filter(
      (variable) => !baselineByName.has(variable.name) && !draftNames.has(variable.name),
    ),
  );
}

export function modelsForInstance(
  snapshot: ServerProvider,
  deltas: WorkbenchAgentDeltas,
): AgentInstanceModel[] {
  const prefs = deltas.models[snapshot.instanceId] ?? {};
  const customIds = new Set(
    Object.hasOwn(deltas.customModels, snapshot.instanceId)
      ? deltas.customModels[snapshot.instanceId]
      : undefined,
  );
  const models: AgentInstanceModel[] = snapshot.models.map((model) => {
    const pref = Object.hasOwn(prefs, model.slug) ? prefs[model.slug] : undefined;
    const custom = customIds.delete(model.slug) || model.isCustom;
    return {
      id: model.slug,
      label: model.name,
      source: custom ? "custom" : "discovered",
      verified:
        !custom ||
        (model.reportedByProvider === true &&
          snapshot.modelDiscoveryCompleted === true &&
          !snapshot.modelsRetained),
      enabled: pref?.enabled ?? (!custom && Boolean(model.isDefault)),
      favorite: pref?.favorite ?? false,
    };
  });
  for (const id of customIds) {
    const pref = Object.hasOwn(prefs, id) ? prefs[id] : undefined;
    models.push({
      id,
      label: id,
      source: "custom",
      verified: false,
      enabled: pref?.enabled ?? false,
      favorite: pref?.favorite ?? false,
    });
  }
  return models;
}

/**
 * The store behind the Agent connection dialog on a T3 server: instances
 * derive from provider registry snapshots (true install, auth and model
 * state), and secrets never round-trip through views because the core mask
 * keeps the stored value in place.
 */
export function createT3AgentInstanceStore(deps: T3AgentInstanceStoreDeps): AgentInstanceStore {
  let baseline = new Map<string, AgentInstance>();
  let loadedDeltas = emptyWorkbenchAgentDeltas();
  return {
    async load() {
      const [snapshots, deltas] = await Promise.all([deps.snapshots(), deps.deltas.read()]);
      const workbench = snapshots.filter((snapshot) => driverOf(snapshot) !== undefined);
      const configs = await Promise.all(
        workbench.map((snapshot) => deps.settings.getProviderInstance(snapshot.instanceId)),
      );
      const instances: AgentInstance[] = [];
      for (const [index, snapshot] of workbench.entries()) {
        const driver = driverOf(snapshot)!;
        const config = configs[index];
        const storedEnvironment = config?.environment ?? [];
        const envVars = await Promise.all(
          storedEnvironment.map(async (variable) => ({
            name: String(variable.name),
            value: await readStoredEnvValue(snapshot.instanceId, variable, deps.secrets),
            secret:
              variable.sensitive ||
              variable.valueRedacted === true ||
              asReference(variable.value) !== undefined,
          })),
        );
        const enabled = config?.enabled ?? snapshot.enabled;
        const lastCheck = Object.hasOwn(deltas.lastCheck, snapshot.instanceId)
          ? deltas.lastCheck[snapshot.instanceId]
          : undefined;
        const authState =
          snapshot.auth.status === "authenticated" &&
          (!snapshot.installed ||
            snapshot.status === "error" ||
            snapshot.availability === "unavailable")
            ? "unknown"
            : snapshot.auth.status;
        instances.push({
          instanceId: snapshot.instanceId,
          provider: DRIVER_TO_PROVIDER[driver],
          displayName: snapshot.displayName ?? snapshot.auth.label ?? driver,
          enabled,
          authState,
          isDefault: false,
          sourceLabel:
            [snapshot.installedVersion ?? snapshot.version, snapshot.auth.label]
              .filter((part) => typeof part === "string" && part.trim())
              .join(" · ") ||
            snapshot.displayName ||
            driver,
          launch: launchFromConfig(driver, config?.config),
          envVars,
          models: modelsForInstance(snapshot, deltas),
          ...(driver === "pi" && snapshot.piAgentTrail !== undefined && enabled
            ? { agentTrail: snapshot.piAgentTrail }
            : {}),
          ...(lastCheck ? { lastCheck } : {}),
        });
      }
      // R13: the stored default stays unless the instance disappeared; then the
      // first available instance leads, and the next save persists that choice.
      const stored = instances.find((instance) => instance.instanceId === deltas.defaultInstanceId);
      const fallback = instances.find(isInstanceAvailable);
      const defaultId = (stored ?? fallback)?.instanceId;
      for (const instance of instances) instance.isDefault = instance.instanceId === defaultId;
      baseline = new Map(
        instances.map((instance) => [instance.instanceId, structuredClone(instance)]),
      );
      loadedDeltas = deltas;
      return instances;
    },

    async save(instances) {
      const deltas = structuredClone(loadedDeltas);
      const defaultId = instances.find((instance) => instance.isDefault)?.instanceId;
      if (defaultId !== undefined) deltas.defaultInstanceId = defaultId;
      const edits: ProviderInstanceEdit[] = [];
      for (const instance of instances) {
        const before = baseline.get(instance.instanceId);
        if (!before) throw new Error("Provider instance must be loaded before saving.");
        if (JSON.stringify(instance.lastCheck) !== JSON.stringify(before.lastCheck)) {
          if (instance.lastCheck) deltas.lastCheck[instance.instanceId] = instance.lastCheck;
          else delete deltas.lastCheck[instance.instanceId];
        }
        const previousModels = new Map(before.models.map((model) => [model.id, model]));
        const storedModels = Object.hasOwn(deltas.models, instance.instanceId)
          ? deltas.models[instance.instanceId]!
          : {};
        const changedModels = instance.models.flatMap((model) => {
          const previous = previousModels.get(model.id);
          const enabledChanged = previous?.enabled !== model.enabled;
          const favoriteChanged = previous?.favorite !== model.favorite;
          if (!enabledChanged && !favoriteChanged) return [];
          const stored = Object.hasOwn(storedModels, model.id) ? storedModels[model.id] : undefined;
          return [
            [
              model.id,
              {
                ...stored,
                ...(enabledChanged ? { enabled: model.enabled } : {}),
                ...(favoriteChanged ? { favorite: model.favorite } : {}),
              },
            ] as const,
          ];
        });
        if (changedModels.length > 0) {
          deltas.models[instance.instanceId] = {
            ...storedModels,
            ...Object.fromEntries(changedModels),
          };
        }
        const addedCustomModels = instance.models
          .filter((model) => model.source === "custom" && !previousModels.has(model.id))
          .map((model) => model.id);
        if (addedCustomModels.length > 0) {
          deltas.customModels[instance.instanceId] = [
            ...(Object.hasOwn(deltas.customModels, instance.instanceId)
              ? deltas.customModels[instance.instanceId]!
              : []),
            ...addedCustomModels,
          ];
        }

        const driver = (
          Object.entries(DRIVER_TO_PROVIDER) as Array<[WorkbenchDriverKind, string]>
        ).find(([, provider]) => provider === instance.provider)?.[0];
        if (!driver) continue;
        const enabledChanged = instance.enabled !== before.enabled;
        const launchChanged = JSON.stringify(instance.launch) !== JSON.stringify(before.launch);
        const environmentChanged =
          JSON.stringify(instance.envVars) !== JSON.stringify(before.envVars);
        if (!enabledChanged && !launchChanged && !environmentChanged) continue;
        const driverKind = ProviderDriverKind.make(driver);
        edits.push({
          instanceId: instance.instanceId,
          async update(current) {
            if (
              current === undefined
                ? instance.instanceId !== defaultInstanceIdForDriver(driverKind)
                : current.driver !== driverKind
            ) {
              throw new AgentConnectionError("instance_not_found");
            }
            return {
              ...current,
              driver: driverKind,
              ...(enabledChanged ? { enabled: instance.enabled } : {}),
              ...(launchChanged
                ? {
                    config: launchToConfig(driver, current?.config, instance.launch, before.launch),
                  }
                : {}),
              ...(environmentChanged
                ? {
                    environment: await mergeEnvironment(
                      instance.instanceId,
                      current?.environment ?? [],
                      instance.envVars,
                      before.envVars,
                      deps.secrets,
                    ),
                  }
                : {}),
            };
          },
        });
      }
      if (edits.length > 0) await deps.settings.updateProviderInstanceConfigs(edits, deltas);
      else await deps.deltas.write(deltas);
    },
  };
}
