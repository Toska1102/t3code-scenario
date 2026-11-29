import { keepFocusInDialog } from "../../src/product-shell/ProductModal";
import { useCopy } from "../../src/i18n/LanguageProvider";
import type { Translate } from "../../src/i18n/copy";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { ProductModal } from "../../src/product-shell/ProductModal";
import type { ConfigurationImpact } from "@t3tools/contracts/workbenchOrganization";
import "./agentConnections.css";
import type { AgentConnectionsGateway } from "../../../../packages/workbench-core/src/agents/application/AgentConnectionsGateway.ts";
import {
  SECRET_MASK,
  type AgentDeviceSummary,
  type AgentEnvVar,
  type AgentLaunchConfig,
  type ConnectionCheckResult,
  type AgentInstanceView,
} from "../../../../packages/workbench-core/src/agents/domain/AgentAvailability.ts";
import { AGENT_DIALOG_PALETTE as P, PROVIDER_LAUNCH_DEFAULTS } from "./agentDialogConfig.ts";
import {
  createAgentConnectionsViewModel,
  type AgentConnectionsViewModel,
} from "./AgentConnectionsViewModel.ts";

export interface AgentConnectionsDialogProps {
  /** The Agent connections gateway port; the server service satisfies it directly. */
  gateway: AgentConnectionsGateway;
  loadImpact: (target: { instanceId: string; modelId?: string }) => Promise<ConfigurationImpact>;
  open: boolean;
  onClose: () => void;
  onSummary?: (summary: AgentDeviceSummary) => void;
  initialSummary?: AgentDeviceSummary;
}

/**
 * Agent 连接 dialog (boards 05.01–05.03): instance list on the left, the
 * selected instance's launch config, environment variables and models on the
 * right. One dialog, three selection states.
 */
export function AgentConnectionsDialog({
  gateway,
  loadImpact,
  open,
  onClose,
  onSummary,
  initialSummary,
}: AgentConnectionsDialogProps) {
  const t = useCopy();
  const [vm] = useState(() =>
    createAgentConnectionsViewModel({
      gateway,
      ...(initialSummary === undefined ? {} : { initialSummary }),
    }),
  );
  const [, render] = useState(0);
  const [checking, setChecking] = useState(false);
  const [modelInput, setModelInput] = useState("");
  const [modelError, setModelError] = useState<{ cause: unknown }>();
  const [modelVerification, setModelVerification] = useState<{
    instanceId: string;
    modelId: string;
    status: "verified" | "not_listed" | "unavailable";
  }>();
  const [secretVisible, setSecretVisible] = useState<Record<string, boolean>>({});
  const [operationFailure, setOperationError] = useState<"load" | "operation">();
  const operationError =
    operationFailure === "load"
      ? t(
          "无法读取 Agent 连接，请重试。已有修改不会丢失。",
          "Could not read the agent connections. Try again. Your edits so far are kept.",
        )
      : operationFailure === "operation"
        ? t(
            "操作未完成。请检查连接或配置后重试，未保存的修改已保留。",
            "The operation did not finish. Check the connection or settings and try again. Unsaved edits are kept.",
          )
        : undefined;
  const [working, setWorking] = useState(false);
  const [disablePreview, setDisablePreview] = useState<{
    instanceId: string;
    modelId?: string;
    label: string;
    impact: ConfigurationImpact;
  }>();
  const [loading, setLoading] = useState(initialSummary === undefined);
  const pending = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const visible = open && vm.summary.totalCount > 0;

  const rerender = useCallback(() => render((n) => n + 1), []);
  const { open: loadSnapshot } = vm;

  useEffect(() => {
    let active = true;
    if (open && initialSummary === undefined)
      void loadSnapshot().then(
        () => {
          if (active) {
            rerender();
            setLoading(false);
          }
        },
        () => {
          if (active) {
            setOperationError("load");
            setLoading(false);
          }
        },
      );
    return () => {
      active = false;
    };
  }, [open, initialSummary, loadSnapshot, rerender]);

  async function run(operation: () => Promise<unknown>) {
    if (pending.current) return;
    pending.current = true;
    setWorking(true);
    setOperationError(undefined);
    try {
      const previous = vm.summary;
      await operation();
      if (vm.summary !== previous) onSummary?.(vm.summary);
      rerender();
    } catch {
      setOperationError("operation");
    } finally {
      pending.current = false;
      setWorking(false);
    }
  }

  function setEnabled(instance: AgentInstanceView, enabled: boolean, modelId?: string) {
    return run(async () => {
      if (!enabled) {
        const target = {
          instanceId: instance.instanceId,
          ...(modelId === undefined ? {} : { modelId }),
        };
        const impact = await loadImpact(target);
        if (impact.nodes.length > 0 || impact.workflows.length > 0) {
          setDisablePreview({
            ...target,
            label: modelId ?? instance.displayName,
            impact,
          });
          return;
        }
      }
      if (modelId === undefined) await vm.setEnabled(instance.instanceId, enabled);
      else await vm.setModelEnabled(instance.instanceId, modelId, enabled);
    });
  }

  useEffect(() => {
    if (!visible || !dialog.current) return;
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, [visible]);

  if (!open) return null;
  if (vm.summary.totalCount === 0)
    return (
      <ProductModal title={t("Agent 连接", "Agent connections")} onClose={onClose}>
        <p role={operationError ? "alert" : "status"}>
          {operationError ??
            (loading
              ? t("正在读取 Agent 连接…", "Reading agent connections…")
              : t(
                  "服务器尚未提供 Agent 实例。请配置 Provider 后重试。",
                  "The server has no agent instances yet. Configure a provider and try again.",
                ))}
        </p>
        <button
          className="product-button"
          disabled={working}
          onClick={() => void run(loadSnapshot)}
        >
          {t("重试", "Retry")}
        </button>
      </ProductModal>
    );

  const selected = vm.summary.instances.find(
    (instance) => instance.instanceId === vm.selectedInstanceId,
  );
  if (!selected) return null;
  const draft = vm.draftFor(selected.instanceId);

  return (
    <>
      <dialog
        ref={dialog}
        className="agent-connections-dialog"
        aria-modal="true"
        aria-label={t("Agent 连接", "Agent connections")}
        aria-busy={working}
        onKeyDown={keepFocusInDialog}
        onCancel={(event) => {
          event.preventDefault();
          if (!pending.current) close(vm, onClose, t);
        }}
      >
        <fieldset
          disabled={working || disablePreview !== undefined}
          className="agent-connections-frame"
          style={{
            width: "100%",
            minWidth: 0,
            margin: 0,
            height: "100%",
            background: P.pageBackground,
            borderRadius: 15,
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            color: P.text,
          }}
        >
          <DialogTitle onClose={() => close(vm, onClose, t)} />
          <div className="agent-connections-body">
            <AgentSummaryList
              summary={vm.summary}
              selectedId={vm.selectedInstanceId}
              onSelect={(id) => {
                vm.selectInstance(id);
                rerender();
              }}
            />
            {selected && (
              <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
                <AgentDetailHeader
                  instance={selected}
                  lastCheck={vm.lastCheckFor(selected.instanceId) ?? selected.lastCheck}
                  checking={checking}
                  hasDraft={vm.isDirty(selected.instanceId)}
                  onToggleEnabled={() => setEnabled(selected, !selected.enabled)}
                  onSetDefault={() => run(() => vm.setDefault(selected.instanceId))}
                  onCheck={async () => {
                    setChecking(true);
                    try {
                      await run(() => vm.checkSelected());
                    } finally {
                      setChecking(false);
                    }
                  }}
                />
                <div className="agent-connections-cards" data-provider={selected.provider}>
                  <LaunchConfigCard
                    vm={vm}
                    instance={selected}
                    launch={draft.launch}
                    rerender={rerender}
                  />
                  <EnvVarsCard
                    vm={vm}
                    instance={selected}
                    envVars={draft.envVars}
                    rerender={rerender}
                    secretVisible={secretVisible}
                    setSecretVisible={setSecretVisible}
                  />
                  <ModelsCard
                    instance={selected}
                    modelInput={modelInput}
                    setModelInput={setModelInput}
                    modelError={modelError ? modelErrorMessage(modelError.cause, t) : ""}
                    onAddModel={async () => {
                      try {
                        await vm.addCustomModel(selected.instanceId, modelInput);
                        setModelError(undefined);
                        setModelInput("");
                      } catch (error) {
                        setModelError({ cause: error });
                      }
                      rerender();
                    }}
                    onVerifyModel={(modelId) =>
                      run(async () => {
                        const outcome = await vm.checkSelected();
                        const status =
                          outcome.status !== "available" || outcome.modelsDiscovered === undefined
                            ? "unavailable"
                            : outcome.modelsDiscovered.includes(modelId)
                              ? "verified"
                              : "not_listed";
                        setModelVerification({ instanceId: selected.instanceId, modelId, status });
                      })
                    }
                    verification={
                      modelVerification?.instanceId === selected.instanceId
                        ? modelVerification
                        : undefined
                    }
                    onToggleModel={(modelId, enabled) => setEnabled(selected, enabled, modelId)}
                    onToggleFavorite={(modelId, favorite) =>
                      run(() => vm.setModelFavorite(selected.instanceId, modelId, favorite))
                    }
                  />
                </div>
                {operationError && !disablePreview && (
                  <p role="alert" style={{ margin: "8px 20px", color: P.text }}>
                    {operationError}
                  </p>
                )}
                <DialogFooter
                  hasUnsavedChanges={vm.hasUnsavedChanges}
                  selectedDirty={vm.isDirty(selected.instanceId)}
                  onDiscard={() => {
                    vm.discardSelected();
                    rerender();
                  }}
                  onSave={() =>
                    run(async () => {
                      await vm.saveSelected();
                      setModelVerification(undefined);
                    })
                  }
                />
              </div>
            )}
          </div>
        </fieldset>
      </dialog>
      {disablePreview && (
        <ProductModal
          title={t("停用影响", "Disable impact")}
          onClose={() => {
            if (!pending.current) setDisablePreview(undefined);
          }}
        >
          <p>
            {t(
              "停用「{name}」将影响以下引用。",
              "Disabling “{name}” affects the references below.",
              {
                name: disablePreview.label,
              },
            )}
          </p>
          <p>
            {t(
              "{nodes} 个组织节点，{workflows} 个任务工作流。",
              "{nodes} organization nodes, {workflows} task workflows.",
              {
                nodes: disablePreview.impact.nodes.length,
                workflows: disablePreview.impact.workflows.length,
              },
            )}
          </p>
          {disablePreview.impact.nodes.length > 0 && (
            <p>
              {t("组织节点：{names}", "Organization nodes: {names}", {
                names: disablePreview.impact.nodes.map((node) => node.name).join(t("、", ", ")),
              })}
            </p>
          )}
          <ul>
            {disablePreview.impact.workflows.map((workflow) => (
              <li key={`${workflow.projectId}/${workflow.id}`}>
                {t("{name}（{project}）", "{name} ({project})", {
                  name: workflow.name,
                  project: workflow.projectName,
                })}
              </li>
            ))}
          </ul>
          <p>
            {t(
              "停用后，相关流程需调整配置才能继续派发。已开始的任务继续使用原配置。",
              "After disabling, affected workflows need new settings before they can dispatch again. Tasks already running keep their original settings.",
            )}
          </p>
          {operationError && <p role="alert">{operationError}</p>}
          <footer className="product-title-row">
            <button
              className="product-button"
              disabled={working}
              onClick={() => setDisablePreview(undefined)}
            >
              {t("取消", "Cancel")}
            </button>
            <button
              className="product-button primary"
              disabled={working}
              onClick={() =>
                void run(async () => {
                  if (disablePreview.modelId === undefined)
                    await vm.setEnabled(disablePreview.instanceId, false);
                  else
                    await vm.setModelEnabled(
                      disablePreview.instanceId,
                      disablePreview.modelId,
                      false,
                    );
                  setDisablePreview(undefined);
                })
              }
            >
              {t("确认停用", "Confirm disable")}
            </button>
          </footer>
        </ProductModal>
      )}
    </>
  );
}

function close(vm: AgentConnectionsViewModel, onClose: () => void, t: Translate) {
  if (
    vm.hasUnsavedChanges &&
    !window.confirm(
      t("有未保存的修改。确定放弃修改并关闭？", "You have unsaved edits. Close and discard them?"),
    )
  )
    return;
  onClose();
}

function modelErrorMessage(error: unknown, t: Translate): string {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === "duplicate_model_id")
    return t("该模型 ID 已存在。", "This model ID already exists.");
  if (code === "invalid_model_id")
    return t("模型 ID 不能为空或包含空白。", "The model ID cannot be empty or contain spaces.");
  return t("添加失败，请重试。", "Could not add the model. Try again.");
}

function DialogTitle({ onClose }: { onClose: () => void }) {
  const t = useCopy();
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "0 20px",
        minHeight: 64,
        flexShrink: 0,
        borderBottom: `1px solid ${P.border}`,
      }}
    >
      <h2 className="agent-dialog-title">{t("Agent 连接", "Agent connections")}</h2>
      <button aria-label={t("关闭", "Close")} onClick={onClose} className="agent-dialog-close">
        ✕
      </button>
    </div>
  );
}

function AgentSummaryList({
  summary,
  selectedId,
  onSelect,
}: {
  summary: AgentConnectionsViewModel["summary"];
  selectedId: string;
  onSelect: (instanceId: string) => void;
}) {
  const t = useCopy();
  return (
    <nav
      className="agent-connections-sidebar"
      aria-label={t("本机 Agent", "Local agents")}
      style={{
        width: 360,
        flexShrink: 0,
        background: "#101a29",
        borderRight: `1px solid ${P.border}`,
        padding: 20,
        display: "flex",
        flexDirection: "column",
        gap: 15,
      }}
    >
      <div className="agent-sidebar-heading">
        <span style={{ fontSize: 17.5, fontWeight: 600 }}>{t("本机 Agent", "Local agents")}</span>
        <span style={{ fontSize: 15, color: P.muted }}>
          {t("{available} / {total} 可用", "{available} / {total} available", {
            available: summary.availableCount,
            total: summary.totalCount,
          })}
        </span>
      </div>
      <ul
        style={{
          listStyle: "none",
          margin: 0,
          padding: 0,
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        {summary.instances.map((instance) => (
          <li key={instance.instanceId}>
            <button
              onClick={() => onSelect(instance.instanceId)}
              aria-current={instance.instanceId === selectedId || undefined}
              className="agent-summary-item"
            >
              <span className="agent-summary-heading">
                <span>{instance.displayName}</span>
                {instance.isDefault && (
                  <span className="agent-default-badge">{t("默认", "Default")}</span>
                )}
                <StatusBadge instance={instance} />
              </span>
              <span className="agent-summary-source">{instance.sourceLabel}</span>
            </button>
          </li>
        ))}
      </ul>
      <p className="agent-sidebar-hint">
        {t(
          "可在团队的组织架构中为岗位绑定 Agent。",
          "Bind agents to roles in the team's organization.",
        )}
      </p>
    </nav>
  );
}

function StatusBadge({ instance }: { instance: AgentInstanceView }) {
  const t = useCopy();
  const label = !instance.enabled
    ? t(instance.statusBadge, "Disabled")
    : instance.authState === "authenticated"
      ? t(instance.statusBadge, "Available")
      : instance.authState === "unauthenticated"
        ? t(instance.statusBadge, "Authentication required")
        : t(instance.statusBadge, "Not checked yet");
  const color =
    instance.statusBadge === "可用"
      ? P.green
      : instance.statusBadge === "需要认证"
        ? P.amber
        : P.muted;
  return (
    <span
      data-status={instance.statusBadge}
      className="agent-status-badge"
      style={{
        color,
        background: `${color}1a`,
        borderColor: `${color}${color === P.amber ? "66" : "4d"}`,
      }}
    >
      <span aria-hidden />
      {label}
    </span>
  );
}

function AgentDetailHeader({
  instance,
  lastCheck,
  checking,
  hasDraft,
  onToggleEnabled,
  onSetDefault,
  onCheck,
}: {
  instance: AgentInstanceView;
  lastCheck: ConnectionCheckResult | undefined;
  checking: boolean;
  hasDraft: boolean;
  onToggleEnabled: () => Promise<void>;
  onSetDefault: () => Promise<void>;
  onCheck: () => Promise<void>;
}) {
  const t = useCopy();
  const checkedAt = lastCheck
    ? t("上次检查 {time}", "Last checked {time}", { time: formatTime(lastCheck.checkedAt) })
    : t("尚未检测", "Not checked yet");
  return (
    <div
      className="agent-detail-header"
      style={{
        borderBottom: `1px solid ${P.border}`,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 16,
        minHeight: 90,
      }}
    >
      <div className="agent-header-summary">
        <div className="agent-header-name">
          <h3 style={{ margin: 0, fontSize: 22.5, lineHeight: "35px", fontWeight: 600 }}>
            {instance.displayName}
          </h3>
          <StatusBadge instance={instance} />
        </div>
        <p style={{ ...hintStyle, marginTop: 2.5 }}>
          {checkedAt}
          {lastCheck?.version && ` · ${lastCheck.version}`}
          {lastCheck && ` · ${lastCheck.message}`}
        </p>
      </div>
      <div className="agent-header-controls">
        <div className="agent-header-actions">
          <Switch
            checked={instance.enabled}
            label={t("启用", "Enabled")}
            onChange={onToggleEnabled}
          />
          <span>{t("启用", "Enabled")}</span>
          <button
            onClick={onSetDefault}
            disabled={!instance.available || instance.isDefault}
            style={ghostButtonStyle}
          >
            {instance.isDefault
              ? t("当前默认", "Current default")
              : t("设为默认", "Set as default")}
          </button>
          <button
            className="agent-check-action"
            onClick={onCheck}
            disabled={checking}
            style={ghostButtonStyle}
          >
            {checking ? t("检测中…", "Checking…") : t("⟳ 检查连接", "⟳ Check connection")}
          </button>
        </div>
        <div className="agent-check-notes" style={hintStyle}>
          <span>
            {hasDraft
              ? t(
                  "仅检查已保存的配置；请先保存再检查当前编辑。",
                  "Checks saved settings only. Save first to check these edits.",
                )
              : t(
                  "检查已保存的配置，不会保存编辑或派发任务。",
                  "Checks saved settings without saving edits or dispatching work.",
                )}
          </span>
          {lastCheck && (
            <span role="status">
              {lastCheck.modelsDiscovered === undefined
                ? t("未获得模型目录。", "No model catalog was returned.")
                : t("提供方发现 {count} 个模型。", "The provider reported {count} models.", {
                    count: lastCheck.modelsDiscovered.length,
                  })}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

function LaunchConfigCard({
  vm,
  instance,
  launch,
  rerender,
}: {
  vm: AgentConnectionsViewModel;
  instance: AgentInstanceView;
  launch: AgentLaunchConfig;
  rerender: () => void;
}) {
  const t = useCopy();
  const defaults = PROVIDER_LAUNCH_DEFAULTS[instance.provider];
  const field = (
    label: string,
    key: keyof typeof launch,
    placeholder: string,
    envSuffix?: string,
  ) => (
    <label className="agent-launch-field">
      {label}
      {envSuffix ? ` · ${envSuffix}` : ""}
      <input
        value={launch[key] ?? ""}
        placeholder={placeholder}
        aria-label={label}
        onChange={(event) => {
          vm.editLaunch(instance.instanceId, { [key]: event.target.value });
          rerender();
        }}
        style={inputStyle}
      />
    </label>
  );
  return (
    <section
      aria-label={t("启动配置", "Launch configuration")}
      className="agent-launch-card"
      data-provider={instance.provider}
      style={cardStyle}
    >
      <h4 style={cardTitleStyle}>{t("启动配置", "Launch configuration")}</h4>
      <div className="agent-launch-fields">
        {field(t("可执行文件", "Executable"), "executable", defaults.executablePlaceholder)}
        {field(t("启动参数", "Launch options"), "args", t("使用默认值", "Use defaults"))}
        {field(
          t("配置目录", "Configuration directory"),
          "configDir",
          defaults.configDirPlaceholder,
          defaults.configDirEnv,
        )}
        {instance.provider === "claude-code" && (
          <div className="agent-compression-fields">
            {field(
              t("压缩阈值", "Compression threshold"),
              "compressionThreshold",
              t("使用默认值", "Use defaults"),
            )}
            {field(
              t("空闲压缩", "Idle compression"),
              "idleCompression",
              t("继承环境设置", "Inherit environment settings"),
            )}
          </div>
        )}
      </div>
      {instance.provider === "pi" && (
        <p style={hintStyle}>
          {!instance.enabled
            ? t(
                "Pi 实例已停用；启用后可检查扩展。",
                "Pi is disabled. Enable it to check the extension.",
              )
            : instance.agentTrail === "verified"
              ? t(
                  "已在保存的 Pi 配置中验证 AgentTrail 扩展文件。",
                  "Verified the official AgentTrail extension file for this Pi configuration.",
                )
              : instance.agentTrail === "extensions_disabled"
                ? t(
                    "已保存的 Pi 启动参数禁用了扩展。",
                    "Extensions are disabled in the saved Pi launch options.",
                  )
                : instance.agentTrail === "not_verified"
                  ? t(
                      "尚未验证此 Pi 配置中的 AgentTrail 扩展文件。",
                      "The AgentTrail extension file could not be verified for this Pi configuration.",
                    )
                  : t(
                      "尚无法确认 Pi AgentTrail 扩展状态；请检查连接。",
                      "Pi AgentTrail extension status is unknown. Check the connection.",
                    )}
        </p>
      )}
    </section>
  );
}

function EnvVarsCard({
  vm,
  instance,
  envVars,
  rerender,
  secretVisible,
  setSecretVisible,
}: {
  vm: AgentConnectionsViewModel;
  instance: AgentInstanceView;
  envVars: AgentEnvVar[];
  rerender: () => void;
  secretVisible: Record<string, boolean>;
  setSecretVisible: (next: Record<string, boolean>) => void;
}) {
  const t = useCopy();
  const setEnvVars = (next: AgentEnvVar[]) => {
    vm.editEnvVars(instance.instanceId, next);
    rerender();
  };
  return (
    <section
      aria-label={t("环境变量", "Environment variables")}
      className="agent-env-card"
      style={cardStyle}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h4 style={cardTitleStyle}>{t("环境变量", "Environment variables")}</h4>
        <button
          onClick={() => setEnvVars([...envVars, { name: "", value: "", secret: false }])}
          className="agent-env-add"
          style={ghostButtonStyle}
        >
          {t("＋ 添加", "＋ Add")}
        </button>
      </div>
      {envVars.length > 0 && (
        <ul
          style={{
            listStyle: "none",
            margin: 0,
            padding: 0,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          {envVars.map((envVar, index) => {
            const key = `${instance.instanceId}/${index}`;
            const masked = envVar.secret && envVar.value === SECRET_MASK;
            const visibleKey = `${key}/${envVar.previousName ?? envVar.name}`;
            const showTypedValue = !masked && secretVisible[visibleKey];
            return (
              <li key={key} className="agent-env-row">
                <input
                  aria-label={t("变量名", "Variable name")}
                  value={envVar.name}
                  onChange={(event) => {
                    const next = [...envVars];
                    next[index] = {
                      ...envVar,
                      name: event.target.value,
                      ...(masked ? { previousName: envVar.previousName ?? envVar.name } : {}),
                    };
                    setEnvVars(next);
                  }}
                  style={inputStyle}
                />
                <input
                  aria-label={t("变量值", "Variable value")}
                  value={envVar.value}
                  type={envVar.secret && !showTypedValue ? "password" : "text"}
                  onChange={(event) => {
                    const next = [...envVars];
                    next[index] = { ...envVar, value: event.target.value };
                    setEnvVars(next);
                  }}
                  style={{ ...inputStyle, flex: 1 }}
                />
                <div className="agent-env-secret">
                  <Switch
                    checked={envVar.secret}
                    label={t("密钥", "Secret")}
                    disabled={masked}
                    onChange={(next) => {
                      const copy = [...envVars];
                      copy[index] = { ...envVar, secret: next };
                      setEnvVars(copy);
                    }}
                  />
                  <span aria-hidden>{t("密钥", "Secret")}</span>
                </div>
                <button
                  aria-label={t("显示或隐藏值", "Show or hide value")}
                  disabled={!envVar.secret || masked}
                  onClick={() =>
                    setSecretVisible({ ...secretVisible, [visibleKey]: !showTypedValue })
                  }
                  className="agent-env-icon"
                >
                  <svg
                    aria-hidden="true"
                    width="20"
                    height="20"
                    viewBox="0 0 20 20"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M2 10s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5Z" />
                    <circle cx="10" cy="10" r="2" />
                    {showTypedValue && <path d="m3 3 14 14" />}
                  </svg>
                </button>
                <button
                  aria-label={t("删除变量", "Delete variable")}
                  onClick={() => setEnvVars(envVars.filter((_, i) => i !== index))}
                  className="agent-env-icon"
                >
                  <svg
                    aria-hidden="true"
                    width="20"
                    height="20"
                    viewBox="0 0 20 20"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M3 5h14M7 5V3h6v2M5 5l1 12h8l1-12M8 8v6m4-6v6" />
                  </svg>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <p style={hintStyle}>
        {instance.provider === "pi"
          ? t(
              "当前实例没有单独设置环境变量。",
              "This instance has no environment variables of its own.",
            )
          : instance.provider === "codex"
            ? t(
                "当前实例沿用设备上的 Codex 登录。",
                "This instance uses the Codex sign-in on this device.",
              )
            : t(
                "凭据保存在运行设备。诊断信息与团队 YAML 不包含密钥。",
                "Credentials stay on the device that runs the agent. Diagnostics and the team YAML never contain secrets.",
              )}
      </p>
    </section>
  );
}

function ModelsCard({
  instance,
  modelInput,
  setModelInput,
  modelError,
  onAddModel,
  onVerifyModel,
  verification,
  onToggleModel,
  onToggleFavorite,
}: {
  instance: AgentInstanceView;
  modelInput: string;
  setModelInput: (value: string) => void;
  modelError: string;
  onAddModel: () => Promise<void>;
  onVerifyModel: (modelId: string) => Promise<void>;
  verification: { modelId: string; status: "verified" | "not_listed" | "unavailable" } | undefined;
  onToggleModel: (modelId: string, enabled: boolean) => Promise<void>;
  onToggleFavorite: (modelId: string, favorite: boolean) => Promise<void>;
}) {
  const t = useCopy();
  return (
    <section aria-label={t("模型", "Models")} className="agent-model-card" style={cardStyle}>
      <h4 style={cardTitleStyle}>{t("模型", "Models")}</h4>
      <div className="agent-model-scroll">
        <table
          className="agent-model-table"
          aria-label={t("{name} 模型", "{name} models", { name: instance.displayName })}
        >
          <thead>
            <tr>
              <th scope="col" aria-label={t("收藏", "Favorite")} />
              <th scope="col">{t("模型", "Model")}</th>
              <th scope="col">{t("来源", "Source")}</th>
              <th scope="col">{t("状态", "Status")}</th>
              <th scope="col">{t("启用", "Enabled")}</th>
            </tr>
          </thead>
          <tbody>
            {instance.models.map((model) => (
              <tr key={model.id}>
                <td>
                  <button
                    aria-label={`${model.favorite ? t("取消收藏", "Unfavorite") : t("收藏", "Favorite")} ${model.label}`}
                    aria-pressed={model.favorite}
                    onClick={() => onToggleFavorite(model.id, !model.favorite)}
                    style={{ color: model.favorite ? P.amber : P.muted }}
                    className="agent-model-favorite"
                  >
                    {model.favorite ? "★" : "☆"}
                  </button>
                </td>
                <td>{model.label}</td>
                <td style={{ color: P.muted }}>
                  {model.source === "discovered"
                    ? t("自动发现", "Discovered")
                    : t("自定义", "Custom")}
                </td>
                <td>
                  <div className="agent-model-status" style={{ color: modelStatusColor(model) }}>
                    <span>{modelStatusText(model, t)}</span>
                    {model.source === "custom" && !model.verified && (
                      <button
                        type="button"
                        style={ghostButtonStyle}
                        onClick={() => onVerifyModel(model.id)}
                      >
                        {t("验证模型", "Verify model")}
                      </button>
                    )}
                  </div>
                </td>
                <td>
                  <Switch
                    checked={model.enabled}
                    label={t("启用 {name}", "Enable {name}", { name: model.label })}
                    disabled={!model.verified && !model.enabled}
                    onChange={(enabled) => onToggleModel(model.id, enabled)}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="agent-model-add">
        <input
          aria-label={t("添加自定义模型 ID", "Add a custom model ID")}
          placeholder={t("添加自定义模型 ID", "Add a custom model ID")}
          value={modelInput}
          onChange={(event) => setModelInput(event.target.value)}
          style={{ ...inputStyle, flex: 1 }}
        />
        <button
          onClick={onAddModel}
          disabled={!modelInput.trim()}
          className="agent-form-action"
          style={ghostButtonStyle}
        >
          {t("添加模型", "Add model")}
        </button>
      </div>
      {verification && (
        <p style={hintStyle} role="status">
          {verification.status === "verified"
            ? t("提供方已报告模型 {model}。", "The provider reported model {model}.", {
                model: verification.modelId,
              })
            : verification.status === "not_listed"
              ? t(
                  "提供方未报告模型 {model}；无法验证。",
                  "The provider did not report model {model}; it could not be verified.",
                  { model: verification.modelId },
                )
              : t(
                  "无法读取此连接的模型目录，暂不能验证。",
                  "This connection did not return a model catalog, so verification is unavailable.",
                )}
        </p>
      )}
      {modelError && (
        <p style={{ ...hintStyle, color: P.red }} role="alert">
          {modelError}
        </p>
      )}
    </section>
  );
}

function modelStatusColor(model: { enabled: boolean; verified: boolean }): string {
  if (!model.verified) return P.amber;
  return model.enabled ? P.green : P.muted;
}

function modelStatusText(model: { enabled: boolean; verified: boolean }, t: Translate): string {
  if (!model.verified) return t("未验证", "Unverified");
  return model.enabled ? t("已启用", "Enabled") : t("已停用", "Disabled");
}

function DialogFooter({
  hasUnsavedChanges,
  selectedDirty,
  onDiscard,
  onSave,
}: {
  hasUnsavedChanges: boolean;
  selectedDirty: boolean;
  onDiscard: () => void;
  onSave: () => Promise<void>;
}) {
  const t = useCopy();
  return (
    <div
      className="agent-dialog-footer"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "16.25px 20px 15px",
        borderTop: `1px solid ${P.border}`,
      }}
    >
      <span style={{ fontSize: 15, color: P.muted }}>
        {hasUnsavedChanges
          ? t("有未保存的修改", "Unsaved edits")
          : t("所有修改已保存", "All changes saved")}
      </span>
      <div style={{ display: "flex", gap: 10 }}>
        <button
          onClick={onDiscard}
          disabled={!selectedDirty}
          className="agent-form-action"
          style={ghostButtonStyle}
        >
          {t("放弃修改", "Discard changes")}
        </button>
        <button
          onClick={onSave}
          disabled={!selectedDirty}
          className="agent-form-action"
          style={primaryButtonStyle}
        >
          {t("保存", "Save")}
        </button>
      </div>
    </div>
  );
}

function Switch({
  checked,
  label,
  disabled,
  onChange,
}: {
  checked: boolean;
  label: string;
  disabled?: boolean;
  onChange: (next: boolean) => void | Promise<void>;
}) {
  return (
    <button
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      style={{
        width: 55,
        height: 30,
        borderRadius: 999,
        border: "none",
        background: checked ? P.accent : "#23272f",
        position: "relative",
        cursor: "pointer",
        padding: 0,
      }}
    >
      <span
        aria-hidden
        style={{
          position: "absolute",
          top: 2.5,
          left: checked ? 27.5 : 2.5,
          width: 25,
          height: 25,
          borderRadius: "50%",
          background: P.pageBackground,
          boxShadow: "0 10px 12px #0000001a, 0 4px 2px #0000001a",
          transition: "left 120ms ease",
        }}
      />
    </button>
  );
}

function formatTime(iso: string): string {
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return iso;
  return new Intl.DateTimeFormat(document.documentElement.lang || undefined, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(timestamp);
}

const cardStyle: CSSProperties = {
  background: P.card,
  border: `1px solid ${P.border}`,
  borderRadius: 20,
  padding: "26.25px 26.25px var(--agent-card-padding-end, 26.25px)",
  display: "flex",
  flexDirection: "column",
};
const cardTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: 17.5,
  lineHeight: "25px",
  fontWeight: 600,
};
const hintStyle: CSSProperties = { margin: 0, fontSize: 15, lineHeight: "20px", color: P.muted };
const inputStyle: CSSProperties = {
  background: P.field,
  border: `1px solid ${P.border}`,
  borderRadius: 12.5,
  color: P.text,
  padding: "10px 15px",
  minHeight: 50,
  fontSize: 17.5,
  fontWeight: 400,
  minWidth: 0,
};
const ghostButtonStyle: CSSProperties = {
  background: P.field,
  border: `1px solid ${P.border}`,
  borderRadius: 12.5,
  color: P.text,
  paddingBlock: 8,
  paddingInline: "var(--agent-action-padding, 16px)",
  minHeight: "var(--agent-action-height, 45px)",
  fontSize: 17.5,
  lineHeight: "25px",
  cursor: "pointer",
};
const primaryButtonStyle: CSSProperties = {
  ...ghostButtonStyle,
  background: P.accent,
  color: P.surface,
  borderColor: P.accent,
  fontWeight: 600,
};
