import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { ProductModal } from "../../src/product-shell/ProductModal";
import type { ConfigurationImpact } from "../../../../packages/workbench-contracts/src/configurationImpact";
import "./agentConnections.css";
import type { AgentConnectionsGateway } from "../../../../packages/workbench-core/src/agents/application/AgentConnectionsGateway.ts";
import {
  SECRET_MASK,
  type AgentEnvVar,
  type AgentInstanceView,
} from "../../../../packages/workbench-core/src/agents/domain/AgentAvailability.ts";
import {
  AGENT_DIALOG_PALETTE as P,
  PROVIDER_ENV_EMPTY_HINTS,
  PROVIDER_LAUNCH_DEFAULTS,
  modelStatus,
} from "./agentDialogConfig.ts";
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
}: AgentConnectionsDialogProps) {
  const [vm] = useState(() => createAgentConnectionsViewModel({ gateway }));
  const [, render] = useState(0);
  const [checking, setChecking] = useState(false);
  const [modelInput, setModelInput] = useState("");
  const [modelError, setModelError] = useState("");
  const [secretVisible, setSecretVisible] = useState<Record<string, boolean>>({});
  const [operationError, setOperationError] = useState<string>();
  const [working, setWorking] = useState(false);
  const [disablePreview, setDisablePreview] = useState<{
    instanceId: string;
    modelId?: string;
    label: string;
    impact: ConfigurationImpact;
  }>();
  const [loading, setLoading] = useState(true);
  const pending = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const visible = open && vm.summary.totalCount > 0;

  const rerender = useCallback(() => render((n) => n + 1), []);
  const { open: loadSnapshot } = vm;

  useEffect(() => {
    let active = true;
    if (open)
      void loadSnapshot().then(
        () => {
          if (active) {
            rerender();
            setLoading(false);
          }
        },
        () => {
          if (active) {
            setOperationError("无法读取 Agent 连接，请重试。已有修改不会丢失。");
            setLoading(false);
          }
        },
      );
    return () => {
      active = false;
    };
  }, [open, loadSnapshot, rerender]);

  async function run(operation: () => Promise<unknown>) {
    if (pending.current) return;
    pending.current = true;
    setWorking(true);
    setOperationError(undefined);
    try {
      await operation();
      rerender();
    } catch {
      setOperationError("操作未完成。请检查连接或配置后重试，未保存的修改已保留。");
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
      <ProductModal title="Agent 连接" onClose={onClose}>
        <p role={operationError ? "alert" : "status"}>
          {operationError ??
            (loading
              ? "正在读取 Agent 连接…"
              : "服务器尚未提供 Agent 实例。请配置 Provider 后重试。")}
        </p>
        <button
          className="product-button"
          disabled={working}
          onClick={() => void run(loadSnapshot)}
        >
          重试
        </button>
      </ProductModal>
    );

  const selected = vm.summary.instances.find(
    (instance) => instance.instanceId === vm.selectedInstanceId,
  );
  if (!selected) return null;

  return (
    <>
      <dialog
        ref={dialog}
        className="agent-connections-dialog"
        aria-modal="true"
        aria-label="Agent 连接"
        aria-busy={working}
        onKeyDown={(event) => {
          if (event.key !== "Tab") return;
          const controls = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>(
              "button, input, select, textarea, a[href], [tabindex]",
            ),
          ).filter(
            (control) =>
              control.tabIndex >= 0 &&
              !control.matches(":disabled") &&
              control.getClientRects().length > 0,
          );
          const boundary = event.shiftKey ? controls[0] : controls.at(-1);
          if (boundary && document.activeElement === boundary) {
            event.preventDefault();
            (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
          }
        }}
        onCancel={(event) => {
          event.preventDefault();
          if (!pending.current) close(vm, onClose);
        }}
      >
        <fieldset
          disabled={working || disablePreview !== undefined}
          className="agent-connections-frame"
          style={{
            width: "100%",
            minWidth: 0,
            margin: 0,
            padding: 0,
            height: "100%",
            background: P.pageBackground,
            border: `2px solid ${P.border}`,
            borderRadius: 14,
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            color: P.text,
          }}
        >
          <DialogTitle onClose={() => close(vm, onClose)} />
          <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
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
                <div
                  className="agent-connections-cards"
                  style={{
                    flex: 1,
                    overflowY: "auto",
                    padding: "20px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 30,
                  }}
                >
                  <LaunchConfigCard vm={vm} instance={selected} rerender={rerender} />
                  <EnvVarsCard
                    vm={vm}
                    instance={selected}
                    rerender={rerender}
                    secretVisible={secretVisible}
                    setSecretVisible={setSecretVisible}
                  />
                  <ModelsCard
                    instance={selected}
                    modelInput={modelInput}
                    setModelInput={setModelInput}
                    modelError={modelError}
                    onAddModel={async () => {
                      try {
                        await vm.addCustomModel(selected.instanceId, modelInput);
                        setModelError("");
                        setModelInput("");
                      } catch (error) {
                        setModelError(modelErrorMessage(error));
                      }
                      rerender();
                    }}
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
                  onDiscard={() => {
                    vm.discardSelected();
                    rerender();
                  }}
                  onSave={() => run(() => vm.saveSelected())}
                />
              </div>
            )}
          </div>
        </fieldset>
      </dialog>
      {disablePreview && (
        <ProductModal
          title="停用影响"
          onClose={() => {
            if (!pending.current) setDisablePreview(undefined);
          }}
        >
          <p>停用「{disablePreview.label}」将影响以下引用。</p>
          <p>
            {disablePreview.impact.nodes.length} 个组织节点，
            {disablePreview.impact.workflows.length} 个任务工作流。
          </p>
          {disablePreview.impact.nodes.length > 0 && (
            <p>组织节点：{disablePreview.impact.nodes.map((node) => node.name).join("、")}</p>
          )}
          <ul>
            {disablePreview.impact.workflows.map((workflow) => (
              <li key={`${workflow.projectId}/${workflow.id}`}>
                {workflow.name}（{workflow.projectName}）
              </li>
            ))}
          </ul>
          <p>停用后，相关流程需调整配置才能继续派发。已开始的任务继续使用原配置。</p>
          {operationError && <p role="alert">{operationError}</p>}
          <footer className="product-title-row">
            <button
              className="product-button"
              disabled={working}
              onClick={() => setDisablePreview(undefined)}
            >
              取消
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
              确认停用
            </button>
          </footer>
        </ProductModal>
      )}
    </>
  );
}

function close(vm: AgentConnectionsViewModel, onClose: () => void) {
  if (vm.hasUnsavedChanges && !window.confirm("有未保存的修改。确定放弃修改并关闭？")) return;
  onClose();
}

function modelErrorMessage(error: unknown): string {
  const code = (error as { code?: string }).code;
  if (code === "duplicate_model_id") return "该模型 ID 已存在。";
  if (code === "invalid_model_id") return "模型 ID 不能为空或包含空白。";
  return "添加失败，请重试。";
}

function DialogTitle({ onClose }: { onClose: () => void }) {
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
      <h2 style={{ margin: 0, fontSize: 17.5, fontWeight: 600 }}>Agent 连接</h2>
      <button aria-label="关闭" onClick={onClose} className="agent-dialog-close">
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
  return (
    <nav
      className="agent-connections-sidebar"
      aria-label="本机 Agent"
      style={{
        width: 360,
        flexShrink: 0,
        background: "#101a29",
        borderRight: `1px solid ${P.border}`,
        padding: 20,
        display: "flex",
        flexDirection: "column",
        gap: 12,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
        <span style={{ fontSize: 17.5, fontWeight: 600 }}>本机 Agent</span>
        <span style={{ fontSize: 15, color: P.muted }}>
          {summary.availableCount} / {summary.totalCount} 可用
        </span>
      </div>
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
        {summary.instances.map((instance) => (
          <li key={instance.instanceId}>
            <button
              onClick={() => onSelect(instance.instanceId)}
              aria-current={instance.instanceId === selectedId || undefined}
              style={{
                width: "100%",
                textAlign: "left",
                padding: "16px 17px",
                minHeight: 83,
                borderRadius: 10,
                border: `1px solid ${instance.instanceId === selectedId ? P.accent : P.border}`,
                background:
                  instance.instanceId === selectedId ? "rgba(26, 221, 255, 0.08)" : P.field,
                color: P.text,
                cursor: "pointer",
                display: "flex",
                flexDirection: "column",
                gap: 4,
              }}
            >
              <span
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  fontSize: 17.5,
                  fontWeight: 600,
                }}
              >
                {instance.displayName}
                <StatusBadge instance={instance} />
              </span>
              <span
                style={{
                  fontSize: 15,
                  color: P.muted,
                  display: "flex",
                  gap: 6,
                  alignItems: "center",
                }}
              >
                {instance.isDefault && <span style={{ color: P.accent }}>默认</span>}
                {instance.sourceLabel}
              </span>
            </button>
          </li>
        ))}
      </ul>
      <p style={{ marginTop: "auto", fontSize: 15, color: P.muted }}>
        可在团队的组织架构中为岗位绑定 Agent。
      </p>
    </nav>
  );
}

function StatusBadge({ instance }: { instance: AgentInstanceView }) {
  const color =
    instance.statusBadge === "可用"
      ? P.green
      : instance.statusBadge === "需要认证"
        ? P.amber
        : P.muted;
  return (
    <span
      data-status={instance.statusBadge}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        fontSize: 11,
        fontWeight: 500,
        color,
        background: `${color}1a`,
        border: `1px solid ${color}55`,
        borderRadius: 999,
        padding: "2px 8px",
      }}
    >
      <span aria-hidden style={{ width: 6, height: 6, borderRadius: "50%", background: color }} />
      {instance.statusBadge}
    </span>
  );
}

function AgentDetailHeader({
  instance,
  lastCheck,
  checking,
  onToggleEnabled,
  onSetDefault,
  onCheck,
}: {
  instance: AgentInstanceView;
  lastCheck: { checkedAt: string; message: string } | undefined;
  checking: boolean;
  onToggleEnabled: () => Promise<void>;
  onSetDefault: () => Promise<void>;
  onCheck: () => Promise<void>;
}) {
  const checkedAt = lastCheck ? `上次检查 ${formatTime(lastCheck.checkedAt)}` : "尚未检测";
  return (
    <div
      className="agent-detail-header"
      style={{
        padding: "15px 20px",
        borderBottom: `1px solid ${P.border}`,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 16,
        minHeight: 90,
      }}
    >
      <div className="agent-header-summary">
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <h3 style={{ margin: 0, fontSize: 23, lineHeight: "35px", fontWeight: 600 }}>
            {instance.displayName}
          </h3>
          <StatusBadge instance={instance} />
        </div>
        <p style={{ margin: "3px 0 0", fontSize: 13, lineHeight: "20px", color: P.muted }}>
          {checkedAt}
          {lastCheck ? ` · ${lastCheck.message}` : ""}
        </p>
      </div>
      <div
        className="agent-header-actions"
        style={{ display: "flex", alignItems: "center", gap: 15 }}
      >
        <Switch checked={instance.enabled} label="启用" onChange={onToggleEnabled} />
        <span>启用</span>
        <button
          onClick={onSetDefault}
          disabled={!instance.available || instance.isDefault}
          style={ghostButtonStyle}
        >
          {instance.isDefault ? "当前默认" : "设为默认"}
        </button>
        <button onClick={onCheck} disabled={checking} style={ghostButtonStyle}>
          {checking ? "检测中…" : "⟳ 检查连接"}
        </button>
      </div>
    </div>
  );
}

function LaunchConfigCard({
  vm,
  instance,
  rerender,
}: {
  vm: AgentConnectionsViewModel;
  instance: AgentInstanceView;
  rerender: () => void;
}) {
  const defaults = PROVIDER_LAUNCH_DEFAULTS[instance.provider];
  const launch = vm.draftFor(instance.instanceId).launch;
  const field = (
    label: string,
    key: keyof typeof launch,
    placeholder: string,
    envSuffix?: string,
  ) => (
    <label
      style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: 13, color: P.muted }}
    >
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
    <section aria-label="启动配置" data-provider={instance.provider} style={cardStyle}>
      <h4 style={cardTitleStyle}>启动配置</h4>
      <div className="agent-launch-fields">
        {field("可执行文件", "executable", defaults.executablePlaceholder)}
        {field("启动参数", "args", defaults.argsPlaceholder)}
        {field(
          "配置目录",
          "configDir",
          `~/${defaults.executablePlaceholder}`,
          defaults.configDirEnv,
        )}
        {instance.provider === "claude-code" &&
          field("压缩阈值", "compressionThreshold", "使用默认值")}
        {instance.provider === "claude-code" &&
          field("空闲压缩", "idleCompression", "继承环境设置")}
      </div>
      {instance.provider === "pi" && <p style={hintStyle}>Pi AgentTrail 扩展 · 尚未检测</p>}
    </section>
  );
}

function EnvVarsCard({
  vm,
  instance,
  rerender,
  secretVisible,
  setSecretVisible,
}: {
  vm: AgentConnectionsViewModel;
  instance: AgentInstanceView;
  rerender: () => void;
  secretVisible: Record<string, boolean>;
  setSecretVisible: (next: Record<string, boolean>) => void;
}) {
  const envVars = vm.draftFor(instance.instanceId).envVars;
  const setEnvVars = (next: AgentEnvVar[]) => {
    vm.editEnvVars(instance.instanceId, next);
    rerender();
  };
  return (
    <section aria-label="环境变量" style={cardStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h4 style={cardTitleStyle}>环境变量</h4>
        <button
          onClick={() => setEnvVars([...envVars, { name: "", value: "", secret: false }])}
          style={ghostButtonStyle}
        >
          ＋ 添加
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
            const key = `${index}`;
            const shown = envVar.secret && !secretVisible[key] ? SECRET_MASK : envVar.value;
            return (
              <li key={key} className="agent-env-row">
                <input
                  aria-label="变量名"
                  value={envVar.name}
                  onChange={(event) => {
                    const next = [...envVars];
                    next[index] = { ...envVar, name: event.target.value };
                    setEnvVars(next);
                  }}
                  style={inputStyle}
                />
                <input
                  aria-label="变量值"
                  value={shown}
                  type={envVar.secret && !secretVisible[key] ? "password" : "text"}
                  onChange={(event) => {
                    const next = [...envVars];
                    next[index] = { ...envVar, value: event.target.value };
                    setEnvVars(next);
                  }}
                  style={{ ...inputStyle, flex: 1 }}
                />
                <Switch
                  checked={envVar.secret}
                  label="密钥"
                  onChange={(next) => {
                    const copy = [...envVars];
                    copy[index] = { ...envVar, secret: next };
                    setEnvVars(copy);
                  }}
                />
                <button
                  aria-label="显示或隐藏值"
                  onClick={() => setSecretVisible({ ...secretVisible, [key]: !secretVisible[key] })}
                  style={ghostButtonStyle}
                >
                  {secretVisible[key] ? "🙈" : "👁"}
                </button>
                <button
                  aria-label="删除变量"
                  onClick={() => setEnvVars(envVars.filter((_, i) => i !== index))}
                  style={ghostButtonStyle}
                >
                  🗑
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <p style={hintStyle}>{PROVIDER_ENV_EMPTY_HINTS[instance.provider]}</p>
    </section>
  );
}

function ModelsCard({
  instance,
  modelInput,
  setModelInput,
  modelError,
  onAddModel,
  onToggleModel,
  onToggleFavorite,
}: {
  instance: AgentInstanceView;
  modelInput: string;
  setModelInput: (value: string) => void;
  modelError: string;
  onAddModel: () => Promise<void>;
  onToggleModel: (modelId: string, enabled: boolean) => Promise<void>;
  onToggleFavorite: (modelId: string, favorite: boolean) => Promise<void>;
}) {
  return (
    <section aria-label="模型" className="agent-model-card" style={cardStyle}>
      <h4 style={cardTitleStyle}>模型</h4>
      <div className="agent-model-scroll">
        <table className="agent-model-table" aria-label={`${instance.displayName} 模型`}>
          <thead>
            <tr>
              <th scope="col" aria-label="收藏" />
              <th scope="col">模型</th>
              <th scope="col">来源</th>
              <th scope="col">状态</th>
              <th scope="col">启用</th>
            </tr>
          </thead>
          <tbody>
            {instance.models.map((model) => (
              <tr key={model.id}>
                <td>
                  <button
                    aria-label={`${model.favorite ? "取消收藏" : "收藏"} ${model.label}`}
                    aria-pressed={model.favorite}
                    onClick={() => onToggleFavorite(model.id, !model.favorite)}
                    style={{ ...ghostButtonStyle, color: model.favorite ? P.amber : P.muted }}
                  >
                    {model.favorite ? "★" : "☆"}
                  </button>
                </td>
                <td>{model.label}</td>
                <td style={{ color: P.muted }}>
                  {model.source === "discovered" ? "自动发现" : "自定义"}
                </td>
                <td style={{ color: modelStatusColor(model) }}>{modelStatus(model)}</td>
                <td>
                  <Switch
                    checked={model.enabled}
                    label={`启用 ${model.label}`}
                    onChange={(enabled) => onToggleModel(model.id, enabled)}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <input
          aria-label="添加自定义模型 ID"
          placeholder="添加自定义模型 ID"
          value={modelInput}
          onChange={(event) => setModelInput(event.target.value)}
          style={{ ...inputStyle, flex: 1 }}
        />
        <button onClick={onAddModel} style={ghostButtonStyle}>
          添加模型
        </button>
      </div>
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

function DialogFooter({
  hasUnsavedChanges,
  onDiscard,
  onSave,
}: {
  hasUnsavedChanges: boolean;
  onDiscard: () => void;
  onSave: () => Promise<void>;
}) {
  return (
    <div
      className="agent-dialog-footer"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "18px 20px",
        borderTop: `1px solid ${P.border}`,
      }}
    >
      <span style={{ fontSize: 15, color: P.muted }}>
        {hasUnsavedChanges ? "有未保存的修改" : "所有修改已保存"}
      </span>
      <div style={{ display: "flex", gap: 8 }}>
        <button onClick={onDiscard} style={ghostButtonStyle}>
          放弃修改
        </button>
        <button onClick={onSave} style={primaryButtonStyle}>
          保存
        </button>
      </div>
    </div>
  );
}

function Switch({
  checked,
  label,
  onChange,
}: {
  checked: boolean;
  label: string;
  onChange: (next: boolean) => void | Promise<void>;
}) {
  return (
    <button
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-checked={checked}
      onClick={() => onChange(!checked)}
      style={{
        width: 55,
        height: 30,
        borderRadius: 999,
        border: "none",
        background: checked ? P.accent : `${P.muted}44`,
        position: "relative",
        cursor: "pointer",
        padding: 0,
      }}
    >
      <span
        aria-hidden
        style={{
          position: "absolute",
          top: 3,
          left: checked ? 28 : 3,
          width: 24,
          height: 24,
          borderRadius: "50%",
          background: checked ? P.surface : P.text,
          transition: "left 120ms ease",
        }}
      />
    </button>
  );
}

function formatTime(iso: string): string {
  const time = iso.slice(11, 16);
  return time || iso;
}

const cardStyle: CSSProperties = {
  background: P.card,
  border: `1px solid ${P.border}`,
  borderRadius: 20,
  padding: 26,
  display: "flex",
  flexDirection: "column",
  gap: 18,
};
const cardTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: 17.5,
  lineHeight: "25px",
  fontWeight: 600,
};
const hintStyle: CSSProperties = { margin: 0, fontSize: 13, lineHeight: "20px", color: P.muted };
const inputStyle: CSSProperties = {
  background: P.field,
  border: `1px solid ${P.border}`,
  borderRadius: 12.5,
  color: P.text,
  padding: "12px 16px",
  minHeight: 50,
  fontSize: 17.5,
  minWidth: 0,
};
const ghostButtonStyle: CSSProperties = {
  background: P.field,
  border: `1px solid ${P.border}`,
  borderRadius: 12.5,
  color: P.text,
  padding: "10px 16px",
  minHeight: 45,
  fontSize: 17.5,
  cursor: "pointer",
};
const primaryButtonStyle: CSSProperties = {
  ...ghostButtonStyle,
  background: P.accent,
  color: P.surface,
  borderColor: P.accent,
  fontWeight: 600,
};
