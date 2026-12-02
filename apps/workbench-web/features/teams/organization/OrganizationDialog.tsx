import { ProductModal } from "../../../src/product-shell/ProductModal";
// 组织架构弹窗（画板 01.02）。仅依赖 React；团队、人员、Agent 实例与保存
// 行为全部经 props 注入，保存权威校验在服务端。挂载入口见 ./index.ts。
import * as SecureRandom from "effect/crypto/SecureRandom";
import { useCopy } from "../../../src/i18n/LanguageProvider";
import type { Translate } from "../../../src/i18n/copy";
import type {
  ConfigurationImpact,
  RoleMemory,
  RoleMemoryHistory,
  SaveRoleMemoryRequest,
  SavedRoleMemory,
  SaveRolePromptRequest,
  StoredOrganization,
} from "@t3tools/contracts/workbenchOrganization";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseImportedOrganization, serializeOrganizationForExport } from "./organizationImport.ts";
import { organizationLayout } from "./organizationLayout.ts";
import { rebaseOrganization } from "./rebaseOrganization.ts";
import { OrganizationTextField } from "./OrganizationTextField.tsx";
import { RoleMemoryField } from "./RoleMemoryField.tsx";
import "./organization.css";
import {
  MAX_LAYERS,
  organizationLayers,
  previewNodeDeletion,
  removeNodes,
  validateOrganization,
  type OrganizationDraft,
  type OrganizationIssue,
  type OrgNode,
  type ReviewRule,
} from "../../../../../packages/workbench-core/src/teams/organization/index.ts";

export interface PersonRef {
  id: string;
  name: string;
}
export interface AgentInstanceRef {
  id: string;
  name: string;
  available: boolean;
  provider?: string;
  models?: readonly string[];
  preferred?: boolean;
}

export interface SaveOrganizationPayload {
  team: { name: string; description: string };
  organization: OrganizationDraft;
  expectedRevision: number;
}

export type SaveOrganizationResult =
  | { ok: true; revision: number }
  | { ok: false; message?: string; issues?: OrganizationIssue[]; conflict?: boolean };

export interface OrganizationDialogProps {
  team: { id: string; name: string; description: string };
  revision: number;
  organization: OrganizationDraft;
  people: PersonRef[];
  agentInstances: AgentInstanceRef[];
  agentSummary?: { available: number; total: number };
  workflowUsageByNode?: Record<string, number>;
  workflowReferences?: ConfigurationImpact["workflows"];
  availableTools?: string[];
  availableModels?: string[];
  onSave: (payload: SaveOrganizationPayload) => Promise<SaveOrganizationResult>;
  onSaveRolePrompt: (nodeId: string, input: SaveRolePromptRequest) => Promise<StoredOrganization>;
  loadRoleMemory: (nodeId: string, signal?: AbortSignal) => Promise<RoleMemory>;
  loadRoleMemoryHistory: (
    nodeId: string,
    beforeRevision: number,
    signal: AbortSignal,
  ) => Promise<RoleMemoryHistory>;
  onSaveRoleMemory: (
    nodeId: string,
    input: SaveRoleMemoryRequest,
  ) => Promise<typeof SavedRoleMemory.Type>;
  onLoadLatest?: () => Promise<StoredOrganization>;
  onExportYaml?: (yaml: string) => void;
  onClose: () => void;
}

// 画板取色
const COLORS = {
  page: "var(--product-background)",
  nav: "var(--product-surface)",
  card: "var(--product-card)",
  canvas: "var(--product-inset)",
  nodeBg: "var(--product-hover)",
  nodeSelectedBg: "var(--product-accent-surface)",
  border: "var(--product-border)",
  nodeBorder: "var(--product-control-border)",
  accent: "var(--product-accent)",
  connector: "var(--product-accent)",
  reportingEdge: "var(--product-accent)",
  text: "var(--product-foreground)",
  muted: "var(--product-muted)",
  danger: "var(--product-error)",
  link: "var(--product-control-border)",
};

const DEFAULT_TOOLS = ["读取文件", "写入文件", "执行命令", "网络检索"];
const DEFAULT_MODELS = ["GPT-5.4", "Claude Sonnet 5.5", "Luna"];

function reviewRuleText(node: OrgNode, organization: OrganizationDraft) {
  return node.reviewRules
    .map(
      (rule) =>
        `${rule.taskType} → ${organization.nodes.find((reviewer) => reviewer.id === rule.reviewerNodeId)?.name ?? rule.reviewerNodeId}${rule.required ? " 必审" : ""}`,
    )
    .join("；");
}

function parseReviewRules(nodeId: string, organization: OrganizationDraft, text: string) {
  const rules: ReviewRule[] = [];
  for (const part of text
    .split("；")
    .map((part) => part.trim())
    .filter(Boolean)) {
    const match = part.match(/^(.+?)\s*→\s*(.+?)\s*(必审|可选)?$/);
    const reviewerName = match?.[2];
    const matches = reviewerName
      ? organization.nodes.filter((node) => node.name === reviewerName)
      : [];
    const taskType = match?.[1]?.trim();
    if (!match || !taskType || matches.length !== 1) return null;
    rules.push({
      id: `${nodeId}-rule-${rules.length + 1}`,
      taskType,
      reviewerNodeId: matches[0]!.id,
      required: match[3] === "必审",
    });
  }
  return rules;
}

function assigneeLabel(
  node: OrgNode,
  people: PersonRef[],
  agents: AgentInstanceRef[],
  t: Translate,
): { text: string; bound: boolean } {
  const assignee = node.assignee;
  if (!assignee) return { text: t("未绑定", "Unassigned"), bound: false };
  if (assignee.kind === "person") {
    return {
      text: people.find((p) => p.id === assignee.personId)?.name ?? t("人员", "Person"),
      bound: true,
    };
  }
  return {
    text: agents.find((a) => a.id === assignee.instanceId)?.name ?? "Agent",
    bound: true,
  };
}

function withRolePrompt(organization: OrganizationDraft, nodeId: string, prompt: string) {
  return {
    ...organization,
    nodes: organization.nodes.map((node) => (node.id === nodeId ? { ...node, prompt } : node)),
  };
}

export function OrganizationDialog(props: OrganizationDialogProps) {
  const t = useCopy();
  const {
    team,
    revision,
    people,
    agentInstances,
    agentSummary,
    workflowUsageByNode = {},
    workflowReferences,
    availableTools = DEFAULT_TOOLS,
    availableModels = DEFAULT_MODELS,
    onSave,
    onLoadLatest,
    onExportYaml,
    onClose,
  } = props;
  const [draft, setDraft] = useState<OrganizationDraft>(props.organization);
  const [parentLayerHints, setParentLayerHints] = useState(() =>
    organizationLayers(props.organization),
  );
  const [ruleDrafts, setRuleDrafts] = useState<Record<string, { text: string; error?: string }>>(
    {},
  );
  const [teamName, setTeamName] = useState(team.name);
  const [teamDescription, setTeamDescription] = useState(team.description);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [issues, setIssues] = useState<OrganizationIssue[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [readingLatest, setReadingLatest] = useState(false);
  const [latest, setLatest] = useState<StoredOrganization>();
  const [base, setBase] = useState<StoredOrganization>(() => ({
    revision,
    organization: props.organization,
    team: { name: team.name, description: team.description },
  }));
  const [layerHint, setLayerHint] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [exportText, setExportText] = useState<string>();
  const [importText, setImportText] = useState("");
  const [importIssues, setImportIssues] = useState<Array<{ field: string; message: string }>>([]);
  const [importPreview, setImportPreview] = useState<{
    organization: OrganizationDraft;
    team: { name: string; description: string };
  } | null>(null);
  const [deletePreview, setDeletePreview] = useState<null | ReturnType<typeof previewNodeDeletion>>(
    null,
  );
  const [deleteCascade, setDeleteCascade] = useState<Record<string, boolean>>({});
  const [rehomeByNode, setRehomeByNode] = useState<Record<string, string>>({});
  const [exitGuard, setExitGuard] = useState(false);
  const [zoom, setZoom] = useState(1);

  const layers = useMemo(() => organizationLayers(draft), [draft]);
  const layout = useMemo(() => organizationLayout(draft), [draft]);
  const selected = selectedId ? (draft.nodes.find((n) => n.id === selectedId) ?? null) : null;
  const savedNode = base.organization.nodes.find((node) => node.id === selectedId);
  const latestNode = latest?.organization.nodes.find((node) => node.id === selectedId);
  // Draft conflicts can hold back the organization base after the prompt itself is saved.
  const promptRevision =
    latest && latestNode && latestNode.prompt === savedNode?.prompt
      ? latest.revision
      : base.revision;
  const boundAgentCount = draft.nodes.filter((n) => n.assignee?.kind === "agent").length;
  const reportingParentIds = useMemo(
    () => new Set(draft.nodes.flatMap((node) => node.parentIds)),
    [draft.nodes],
  );
  const root = draft.nodes.find((n) => n.id === draft.rootNodeId) ?? null;

  // 未保存修改守卫：弹窗退出规则（取消、返回、Esc、关闭走同一入口）。
  const edited = { team: { name: teamName, description: teamDescription }, organization: draft };
  const dirty =
    teamName !== base.team.name ||
    teamDescription !== base.team.description ||
    draft.nodes.some((node) => {
      const pending = ruleDrafts[node.id];
      return pending !== undefined && pending.text !== reviewRuleText(node, draft);
    }) ||
    JSON.stringify(draft) !== JSON.stringify(base.organization);
  const recovery = latest ? rebaseOrganization(base, edited, latest, false) : undefined;
  const requestClose = useCallback(() => {
    if (dirty) setExitGuard(true);
    else onClose();
  }, [dirty, onClose]);

  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialogRef.current!;
    const trigger = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);

  const addNode = () => {
    const parent = selected ?? root;
    const parentLayer = parent
      ? (layers.get(parent.id) ?? parentLayerHints.get(parent.id) ?? 1)
      : 0;
    if (parentLayer >= MAX_LAYERS) {
      setLayerHint(true);
      return;
    }
    setLayerHint(false);
    const node: OrgNode = {
      id: `node-${SecureRandom.uuidV4Unsafe()}`,
      name: "新岗位",
      type: "role",
      responsibility: "",
      assignee: null,
      parentIds: parent ? [parent.id] : [],
      reviewRules: [],
      prompt: "",
      tools: [],
      tokenLimit: null,
      models: [],
    };
    setParentLayerHints((current) => new Map([...current, ...layers, [node.id, parentLayer + 1]]));
    setDraft((current) => ({
      rootNodeId: current.nodes.length === 0 ? node.id : current.rootNodeId,
      nodes: [...current.nodes, node],
    }));
    setSelectedId(node.id);
    setIssues([]);
    setSaveMessage(null);
  };

  const updateNode = (nodeId: string, patch: Partial<OrgNode>) => {
    if (patch.parentIds) {
      setParentLayerHints((current) => new Map([...current, ...layers]));
    }
    setDraft((current) => ({
      ...current,
      nodes: current.nodes.map((n) => (n.id === nodeId ? { ...n, ...patch } : n)),
    }));
    setIssues([]);
  };

  function readRuleDrafts(onlyNodeId?: string) {
    const found: OrganizationIssue[] = [];
    const organization = {
      ...draft,
      nodes: draft.nodes.map((node) => {
        const pending = ruleDrafts[node.id];
        if (
          !pending ||
          (onlyNodeId !== undefined && node.id !== onlyNodeId) ||
          pending.text === reviewRuleText(node, draft)
        )
          return node;
        const reviewRules = parseReviewRules(node.id, draft, pending.text);
        if (reviewRules === null) {
          found.push({
            code: "invalid_review_rule",
            nodeId: node.id,
            message: t(
              "评审规则需要形如「简历审核 → HR 总管 必审」，且评审节点名称唯一存在",
              "Review rules must look like “Resume screening → HR manager 必审”, and the reviewer node name must be unique",
            ),
          });
          return node;
        }
        return { ...node, reviewRules };
      }),
    };
    return { organization, issues: found };
  }

  function commitRuleDraft(nodeId: string) {
    if (!ruleDrafts[nodeId]) return;
    const next = readRuleDrafts(nodeId);
    const issue = next.issues[0];
    if (issue) {
      setRuleDrafts((current) => ({
        ...current,
        [nodeId]: { ...current[nodeId]!, error: issue.message },
      }));
      return;
    }
    setDraft(next.organization);
    setRuleDrafts((current) => {
      const next = { ...current };
      delete next[nodeId];
      return next;
    });
    setIssues([]);
  }

  const deletion = deletePreview?.ok ? deletePreview.preview : undefined;
  const removedIds = new Set(
    deletion
      ? [
          deletion.nodeId,
          ...deletion.descendants.filter((node) => deleteCascade[node.id]).map((node) => node.id),
        ]
      : [],
  );
  const orphans = deletion
    ? draft.nodes.filter(
        (node) =>
          !removedIds.has(node.id) &&
          node.parentIds.length > 0 &&
          node.parentIds.every((id) => removedIds.has(id)),
      )
    : [];
  function rehomeCandidates(nodeId: string) {
    return draft.nodes.filter(
      (node) =>
        !removedIds.has(node.id) && (layers.get(node.id) ?? 0) === (layers.get(nodeId) ?? 1) - 1,
    );
  }
  const unresolvedOrphans = orphans.some(
    (node) => !rehomeCandidates(node.id).some((parent) => parent.id === rehomeByNode[node.id]),
  );

  function confirmDelete() {
    if (!deletion || unresolvedOrphans) return;
    const orphanIds = new Set(orphans.map((node) => node.id));
    const next = removeNodes(draft, [...removedIds]);
    setDraft({
      ...next,
      nodes: next.nodes.map((node) =>
        orphanIds.has(node.id) ? { ...node, parentIds: [rehomeByNode[node.id]!] } : node,
      ),
    });
    setSelectedId(null);
    setDeletePreview(null);
  }

  async function readLatest() {
    if (!onLoadLatest || readingLatest || saving) return;
    setReadingLatest(true);
    setSaveMessage(null);
    try {
      setLatest(await onLoadLatest());
    } catch (error) {
      setSaveMessage(
        error instanceof Error
          ? error.message
          : t("读取最新修订失败，请重试。", "Could not load the latest revision. Try again."),
      );
    } finally {
      setReadingLatest(false);
    }
  }

  function applyRecovery(preferLocal: boolean) {
    if (!latest || !recovery) return;
    const next = preferLocal ? rebaseOrganization(base, edited, latest, true) : recovery;
    setBase(latest);
    setParentLayerHints(
      (current) => new Map([...current, ...organizationLayers(latest.organization)]),
    );
    setDraft(next.organization);
    setTeamName(next.team.name);
    setTeamDescription(next.team.description);
    if (!next.organization.nodes.some((node) => node.id === selectedId)) setSelectedId(null);
    setIssues(validateOrganization(next.organization));
    setLatest(undefined);
    setStale(false);
    setSaveMessage(
      t(
        "已合并最新修订。检查草稿后可再次保存。",
        "Latest revision merged. Review the draft before saving again.",
      ),
    );
  }

  function rebaseSavedField(stored: StoredOrganization, savedBase = base, savedDraft = draft) {
    const merged = rebaseOrganization(
      savedBase,
      { ...edited, organization: savedDraft },
      stored,
      false,
    );
    if (merged.conflicts.length > 0) {
      setBase(savedBase);
      setDraft(savedDraft);
      setLatest(stored);
      setStale(true);
      return;
    }
    setBase(stored);
    setDraft(merged.organization);
    setTeamName(merged.team.name);
    setTeamDescription(merged.team.description);
    setParentLayerHints(
      (current) => new Map([...current, ...organizationLayers(stored.organization)]),
    );
    setLatest(undefined);
    setStale(false);
  }

  async function saveRolePrompt(nodeId: string, input: SaveRolePromptRequest) {
    setSaving(true);
    try {
      const stored = await props.onSaveRolePrompt(nodeId, input);
      rebaseSavedField(
        stored,
        { ...base, organization: withRolePrompt(base.organization, nodeId, input.prompt) },
        withRolePrompt(draft, nodeId, input.prompt),
      );
    } finally {
      setSaving(false);
    }
  }

  async function saveRoleMemory(nodeId: string, input: SaveRoleMemoryRequest) {
    setSaving(true);
    try {
      const { stored } = await props.onSaveRoleMemory(nodeId, input);
      rebaseSavedField(stored);
    } finally {
      setSaving(false);
    }
  }

  const save = async () => {
    if (saving || stale) return;
    const next = readRuleDrafts();
    const found = [...next.issues, ...validateOrganization(next.organization)];
    if (!teamName.trim()) {
      found.push({ code: "name_required", message: t("团队名称必填", "Team name is required") });
    }
    if (found.length > 0) {
      setIssues(found);
      const firstNode = found.find((i) => i.nodeId)?.nodeId;
      if (firstNode) setSelectedId(firstNode);
      setSaveMessage(null);
      return;
    }
    setDraft(next.organization);
    setRuleDrafts({});
    setSaveMessage(null);
    setSaving(true);
    try {
      const result = await onSave({
        team: { name: teamName.trim(), description: teamDescription },
        organization: next.organization,
        expectedRevision: base.revision,
      });
      if (result.ok) {
        onClose();
      } else {
        if (result.conflict && onLoadLatest) setStale(true);
        // 服务失败：保留草稿与输入，给出可重试的错误。
        setSaveMessage(result.message ?? t("保存失败，请重试", "Could not save. Try again."));
        if (result.issues) {
          setIssues(result.issues);
          const firstNode = result.issues.find((i) => i.nodeId)?.nodeId;
          if (firstNode) setSelectedId(firstNode);
        }
      }
    } finally {
      setSaving(false);
    }
  };

  const exportYaml = () => {
    // 校验后导出；序列化复用服务端同构 YAML 适配器，凭据与私有绑定不随文件导出。
    const next = readRuleDrafts();
    const found = [...next.issues, ...validateOrganization(next.organization)];
    if (found.length > 0) {
      setIssues(found);
      setSaveMessage(
        t(
          "组织存在校验问题，修正后才能导出 YAML",
          "Fix the validation issues before exporting YAML",
        ),
      );
      const firstNode = found.find((i) => i.nodeId)?.nodeId;
      if (firstNode) setSelectedId(firstNode);
      return;
    }
    const yaml = serializeOrganizationForExport(next.organization, {
      name: teamName.trim(),
      description: teamDescription,
    });
    setExportText(yaml);
  };

  const downloadYaml = (yaml: string) => {
    if (onExportYaml) {
      onExportYaml(yaml);
    } else {
      const blob = new Blob([yaml], { type: "text/yaml" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${teamName || "organization"}.yaml`;
      anchor.click();
      URL.revokeObjectURL(url);
    }
  };

  function closeImport() {
    setImportOpen(false);
    setImportIssues([]);
    setImportPreview(null);
  }

  const selectedLayer = selected
    ? (layers.get(selected.id) ?? parentLayerHints.get(selected.id))
    : undefined;
  const parentCandidates =
    selected && selectedLayer !== undefined
      ? draft.nodes.filter((n) => n.id !== selected.id && layers.get(n.id) === selectedLayer - 1)
      : [];

  const inputStyle: React.CSSProperties = {
    width: "100%",
    boxSizing: "border-box",
    background: COLORS.page,
    border: "1px solid var(--product-control-border)",
    borderRadius: 12.5,
    color: COLORS.text,
    font: "400 17.5px Inter, system-ui, sans-serif",
    lineHeight: "24px",
    minHeight: 50,
    padding: "12px 17px",
  };
  const labelStyle: React.CSSProperties = {
    color: COLORS.muted,
    font: "500 15px Inter, system-ui, sans-serif",
    lineHeight: "20px",
    marginBottom: 7,
    display: "block",
  };

  return (
    <dialog
      ref={dialogRef}
      className="organization-dialog"
      aria-label={t("组织架构", "Organization")}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        requestClose();
      }}
      style={{
        position: "fixed",
        inset: 0,
        width: "100vw",
        height: "100dvh",
        maxWidth: "none",
        maxHeight: "none",
        margin: 0,
        padding: 0,
        border: 0,
        boxSizing: "border-box",
        background: COLORS.page,
        color: COLORS.text,
        fontFamily: "Inter, system-ui, sans-serif",
        overflow: "auto",
        zIndex: 50,
      }}
    >
      {/* 顶部导航 */}
      <header
        style={{
          background: COLORS.nav,
          borderBottom: `1px solid ${COLORS.border}`,
          height: 80,
          display: "flex",
          alignItems: "center",
          padding: "0 40px",
          gap: 12,
          position: "sticky",
          top: 0,
          zIndex: 2,
        }}
      >
        <span
          aria-hidden="true"
          style={{
            width: 35,
            height: 35,
            border: "1.5px solid var(--product-accent-border)",
            borderRadius: 12.5,
            display: "grid",
            placeItems: "center",
            color: COLORS.accent,
            fontWeight: 600,
          }}
        >
          A
        </span>
        <ol
          style={{
            display: "flex",
            gap: 7,
            listStyle: "none",
            margin: 0,
            padding: 0,
            fontSize: 17.5,
          }}
        >
          <li style={{ fontWeight: 600 }}>{teamName || t("团队", "Team")}</li>
          <li aria-hidden="true" style={{ color: COLORS.muted }}>
            /
          </li>
          <li style={{ color: COLORS.muted }}>{t("组织架构", "Organization")}</li>
        </ol>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          onClick={requestClose}
          style={{
            background: COLORS.page,
            border: `1px solid ${COLORS.border}`,
            borderRadius: 12.5,
            color: COLORS.text,
            height: 45,
            padding: "0 17px",
            fontSize: 17.5,
          }}
        >
          {t("返回", "Back")}
        </button>
        {agentSummary && (
          <span
            style={{
              background: COLORS.page,
              border: `1px solid ${COLORS.border}`,
              borderRadius: 12.5,
              height: 45,
              display: "inline-flex",
              alignItems: "center",
              padding: "0 17px",
              gap: 10,
              fontSize: 17.5,
              fontWeight: 500,
            }}
          >
            {t("Agent 连接", "Agent connections")}
            <span style={{ color: COLORS.muted, fontSize: 15 }}>
              {t("{available} / {total} 可用", "{available} / {total} available", {
                available: agentSummary.available,
                total: agentSummary.total,
              })}
            </span>
          </span>
        )}
      </header>

      <main
        className="organization-content"
        style={{
          width: "calc(100% - 64px)",
          maxWidth: 2240,
          margin: "0 auto",
          padding: "48px 0 0",
        }}
      >
        <h1 style={{ fontSize: 44, lineHeight: "58px", fontWeight: 600, margin: "0 0 28px" }}>
          {t("组织架构", "Organization")}
        </h1>

        {/* 团队配置 */}
        <section
          aria-label={t("团队配置", "Team settings")}
          className="organization-team-card"
          style={{ background: COLORS.card }}
        >
          <div className="organization-team-fields">
            <div style={{ flex: "1 1 320px" }}>
              <h2 style={{ fontSize: 28, lineHeight: "44px", fontWeight: 600, margin: 0 }}>
                {t("团队配置", "Team settings")}
              </h2>
              <p className="organization-team-hint">
                {t(
                  "从上到下按层级展开，连线表示直接汇报关系。",
                  "Levels expand from top to bottom; connecting lines show direct reporting relationships.",
                )}
              </p>
            </div>
            <div style={{ flex: "0 1 300px" }}>
              <label htmlFor="team-name" style={labelStyle}>
                {t("团队名称", "Team name")}
              </label>
              <input
                id="team-name"
                aria-label={t("团队名称", "Team name")}
                value={teamName}
                onChange={(e) => setTeamName(e.target.value)}
                style={inputStyle}
              />
            </div>
            <div style={{ flex: "0 1 530px" }}>
              <label htmlFor="team-description" style={labelStyle}>
                {t("团队描述", "Team description")}
              </label>
              <input
                id="team-description"
                aria-label={t("团队描述", "Team description")}
                value={teamDescription}
                onChange={(e) => setTeamDescription(e.target.value)}
                style={inputStyle}
              />
            </div>
          </div>

          {/* 组织树操作 */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 12,
              borderBottom: `1px solid ${COLORS.border}`,
              padding: "14px 32px",
              flexWrap: "wrap",
            }}
          >
            <button
              type="button"
              onClick={addNode}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 10,
                background: COLORS.page,
                border: `1px solid ${COLORS.border}`,
                borderRadius: 12.5,
                color: COLORS.text,
                height: 45,
                padding: "0 17px",
                fontSize: 17.5,
                fontWeight: 500,
              }}
            >
              <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20">
                <path d="M10 4v12M4 10h12" stroke="currentColor" strokeWidth="1.6" fill="none" />
              </svg>
              {t("添加节点", "Add node")}
            </button>
            {layerHint ? (
              <span style={{ color: COLORS.danger, fontSize: 15 }}>
                {t(
                  "第三层节点下不能再添加，请选择其他上级节点",
                  "Cannot add under a third-level node. Pick a different parent node",
                )}
              </span>
            ) : (
              <span style={{ color: COLORS.muted, fontSize: 15 }}>
                {t(
                  "新节点会挂在当前选中节点下",
                  "New nodes are added under the currently selected node",
                )}
              </span>
            )}
            <span style={{ flex: 1 }} />
            <button
              type="button"
              onClick={() => {
                setImportOpen(true);
                setImportIssues([]);
              }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 10,
                background: COLORS.page,
                border: `1px solid ${COLORS.border}`,
                borderRadius: 12.5,
                color: COLORS.text,
                height: 45,
                padding: "0 17px",
                fontSize: 17.5,
                fontWeight: 500,
              }}
            >
              <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20">
                <path
                  d="M10 3v10m0 0 4-4m-4 4-4-4M4 16h12"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  fill="none"
                />
              </svg>
              {t("导入 YAML", "Import YAML")}
            </button>
            <button
              type="button"
              onClick={exportYaml}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 10,
                background: COLORS.page,
                border: `1px solid ${COLORS.border}`,
                borderRadius: 12.5,
                color: COLORS.text,
                height: 45,
                padding: "0 17px",
                fontSize: 17.5,
                fontWeight: 500,
              }}
            >
              <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20">
                <path
                  d="M10 13V3m0 0 4 4m-4-4-4 4M4 16h12"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  fill="none"
                />
              </svg>
              {t("导出 YAML", "Export YAML")}
            </button>
          </div>

          {/* 组织汇报关系图 */}
          <div
            data-role="canvas"
            aria-label={t("组织汇报关系图", "Organization reporting graph")}
            onPointerDown={(e) => {
              if (e.target === e.currentTarget) setSelectedId(null);
            }}
            onWheel={(e) => {
              // 画布可原生滚动平移；Ctrl+滚轮缩放。
              if (!e.ctrlKey) return;
              setZoom((z) => Math.min(1.6, Math.max(0.6, z - e.deltaY * 0.002)));
            }}
            style={{
              backgroundColor: COLORS.canvas,
              height: 640,
              overflow: "auto",
              position: "relative",
              cursor: "grab",
            }}
          >
            <div
              style={{
                position: "absolute",
                top: 8,
                right: 12,
                display: "flex",
                gap: 6,
                zIndex: 1,
              }}
            >
              <button
                type="button"
                aria-label={t("放大画布", "Zoom in")}
                onClick={() => setZoom((z) => Math.min(1.6, z + 0.1))}
                style={{
                  background: COLORS.nodeBg,
                  border: `1px solid ${COLORS.nodeBorder}`,
                  borderRadius: 8,
                  color: COLORS.text,
                  width: 32,
                  height: 32,
                }}
              >
                +
              </button>
              <button
                type="button"
                aria-label={t("缩小画布", "Zoom out")}
                onClick={() => setZoom((z) => Math.max(0.6, z - 0.1))}
                style={{
                  background: COLORS.nodeBg,
                  border: `1px solid ${COLORS.nodeBorder}`,
                  borderRadius: 8,
                  color: COLORS.text,
                  width: 32,
                  height: 32,
                }}
              >
                −
              </button>
              <button
                type="button"
                aria-label={t("重置画布视图", "Reset canvas view")}
                onClick={() => setZoom(1)}
                style={{
                  background: COLORS.nodeBg,
                  border: `1px solid ${COLORS.nodeBorder}`,
                  borderRadius: 8,
                  color: COLORS.text,
                  width: 32,
                  height: 32,
                }}
              >
                ⟳
              </button>
            </div>
            <div
              style={{
                transform: `scale(${zoom})`,
                transformOrigin: "top center",
                position: "relative",
                width: layout.width,
                height: layout.height,
                margin: "0 auto",
              }}
            >
              <svg
                aria-hidden="true"
                width={layout.width}
                height={layout.height}
                style={{ position: "absolute", inset: 0 }}
              >
                <defs>
                  <marker
                    id="wb-arrow"
                    markerWidth="14"
                    markerHeight="12"
                    markerUnits="userSpaceOnUse"
                    refX="12"
                    refY="6"
                    orient="auto"
                  >
                    <path
                      d="M4 1 L12 6 L4 11"
                      fill="none"
                      stroke={COLORS.reportingEdge}
                      strokeWidth="2.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </marker>
                </defs>
                {draft.nodes.flatMap((child) =>
                  child.parentIds.map((parentId) => {
                    const from = layout.positions.get(parentId);
                    const to = layout.positions.get(child.id);
                    if (!from || !to) return null;
                    const x1 = from.x + from.width / 2;
                    const y1 = from.y + from.height;
                    const x2 = to.x + to.width / 2;
                    const y2 = to.y;
                    const midY = (y1 + y2) / 2;
                    return (
                      <path
                        key={`${parentId}->${child.id}`}
                        d={`M ${x1} ${y1} V ${midY} H ${x2} V ${y2 - 4}`}
                        fill="none"
                        stroke={COLORS.reportingEdge}
                        strokeWidth="2.4"
                        strokeLinejoin="round"
                        markerEnd="url(#wb-arrow)"
                      />
                    );
                  }),
                )}
              </svg>
              {draft.nodes.map((node) => {
                const pos = layout.positions.get(node.id);
                if (!pos) return null;
                const isSelected = node.id === selectedId;
                const label = assigneeLabel(node, people, agentInstances, t);
                return (
                  <button
                    key={node.id}
                    type="button"
                    data-node-id={node.id}
                    aria-pressed={isSelected}
                    onClick={() => {
                      setSelectedId(node.id);
                      setLayerHint(false);
                    }}
                    style={{
                      position: "absolute",
                      left: pos.x,
                      top: pos.y,
                      width: pos.width,
                      minHeight: pos.height,
                      background: isSelected ? COLORS.nodeSelectedBg : COLORS.nodeBg,
                      border: `1px solid ${isSelected ? COLORS.connector : COLORS.nodeBorder}`,
                      borderRadius: 12,
                      color: COLORS.text,
                      textAlign: "center",
                      padding: pos.layer === 1 ? "15px 8px" : "11px 8px",
                      outline: isSelected ? `2px solid ${COLORS.connector}33` : "none",
                      outlineOffset: 2,
                      cursor: "pointer",
                    }}
                  >
                    {node.parentIds.length > 0 && (
                      <span
                        aria-hidden="true"
                        className="organization-node-port organization-node-port-in"
                      />
                    )}
                    {reportingParentIds.has(node.id) && (
                      <span
                        aria-hidden="true"
                        className="organization-node-port organization-node-port-out"
                      />
                    )}
                    <span
                      style={{
                        display: "block",
                        fontSize: pos.layer === 1 ? 20 : 19,
                        lineHeight: "26px",
                        fontWeight: 600,
                      }}
                    >
                      {node.name}
                    </span>
                    <span
                      style={{
                        display: "block",
                        fontSize: pos.layer === 1 ? 14 : 13,
                        lineHeight: pos.layer === 1 ? "21px" : "20px",
                        marginTop: 6,
                        color: node.assignee?.kind === "agent" ? COLORS.accent : COLORS.muted,
                      }}
                    >
                      {label.text}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        {/* 所选岗位配置 */}
        <section
          data-role="node-form"
          aria-label={t("所选岗位配置", "Selected role settings")}
          style={{
            background: COLORS.card,
            border: `1px solid ${COLORS.border}`,
            borderRadius: 14,
            padding: 36,
            marginTop: 32,
          }}
        >
          {selected ? (
            <NodeForm
              key={selected.id}
              node={selected}
              draft={draft}
              layers={layers}
              people={people}
              agentInstances={agentInstances}
              parentCandidates={parentCandidates}
              availableTools={availableTools}
              availableModels={availableModels}
              issues={issues.filter((i) => i.nodeId === selected.id)}
              inputStyle={inputStyle}
              labelStyle={labelStyle}
              ruleDraft={ruleDrafts[selected.id]?.text ?? reviewRuleText(selected, draft)}
              ruleError={
                ruleDrafts[selected.id]?.error ??
                issues.find(
                  (issue) => issue.code === "invalid_review_rule" && issue.nodeId === selected.id,
                )?.message
              }
              onRuleChange={(text) => {
                setRuleDrafts((current) => ({ ...current, [selected.id]: { text } }));
                setIssues([]);
              }}
              onRuleBlur={() => commitRuleDraft(selected.id)}
              onUpdate={(patch) => updateNode(selected.id, patch)}
              textFields={
                savedNode ? (
                  <>
                    <OrganizationTextField
                      kind="prompt"
                      value={selected.prompt}
                      revision={promptRevision}
                      disabled={readingLatest}
                      saving={saving}
                      onSave={(request, prompt) =>
                        saveRolePrompt(selected.id, { ...request, prompt })
                      }
                    />
                    <RoleMemoryField
                      nodeId={selected.id}
                      load={props.loadRoleMemory}
                      loadHistory={props.loadRoleMemoryHistory}
                      save={saveRoleMemory}
                      disabled={readingLatest}
                      saving={saving}
                    />
                  </>
                ) : (
                  <div>
                    <label htmlFor={`prompt-${selected.id}`} style={labelStyle}>
                      {t("初始岗位提示词", "Initial role prompt")}
                    </label>
                    <textarea
                      id={`prompt-${selected.id}`}
                      rows={4}
                      value={selected.prompt}
                      onChange={(event) => updateNode(selected.id, { prompt: event.target.value })}
                      style={inputStyle}
                    />
                    <p className="product-muted">
                      {t(
                        "保存团队时会创建此岗位并保存提示词。",
                        "Save team to create this role with its prompt.",
                      )}
                    </p>
                  </div>
                )
              }
              onDelete={() => {
                setDeletePreview(previewNodeDeletion(draft, selected.id));
                setDeleteCascade({});
                setRehomeByNode({});
              }}
            />
          ) : (
            <p style={{ color: COLORS.muted, fontSize: 17.5, margin: 0 }}>
              {t(
                "在组织图中选择节点后在此配置岗位、汇报关系与评审规则。",
                "Select a node in the graph to configure its role, reporting lines, and review rules here.",
              )}
            </p>
          )}
        </section>
      </main>

      {/* 页脚 */}
      <footer
        style={{
          borderTop: `1px solid ${COLORS.border}`,
          marginTop: 32,
          padding: "20px 0 24px",
          width: "calc(100% - 64px)",
          maxWidth: 2240,
          marginInline: "auto",
          display: "flex",
          alignItems: "center",
          gap: 16,
          position: "sticky",
          bottom: 0,
          background: COLORS.page,
        }}
      >
        <span style={{ color: COLORS.muted, fontSize: 15 }}>
          {t("{nodes} 个节点 · {agents} 个绑定 Agent", "{nodes} nodes · {agents} bound agents", {
            nodes: draft.nodes.length,
            agents: boundAgentCount,
          })}
        </span>
        {issues.length > 0 && (
          <ul
            aria-label={t("校验问题", "Validation issues")}
            style={{ color: COLORS.danger, fontSize: 15, margin: 0, paddingLeft: 20 }}
          >
            {issues.slice(0, 3).map((issue) => (
              <li key={`${issue.code}-${issue.nodeId ?? ""}`}>{issue.message}</li>
            ))}
          </ul>
        )}
        {saveMessage && (
          <span role="status" style={{ color: COLORS.danger, fontSize: 15 }}>
            {saveMessage}
          </span>
        )}
        {stale && (
          <div className="product-actions">
            {!recovery ? (
              <button
                className="product-button"
                type="button"
                onClick={readLatest}
                disabled={readingLatest || saving}
              >
                {readingLatest
                  ? t("加载中…", "Loading…")
                  : t("读取最新修订", "Load latest revision")}
              </button>
            ) : recovery.conflicts.length > 0 ? (
              <>
                <p role="status">
                  {t("这些对象的修改有冲突：{objects}", "Conflicting edits in {objects}", {
                    objects: recovery.conflicts.join(", "),
                  })}
                </p>
                <button
                  className="product-button"
                  type="button"
                  onClick={() => applyRecovery(false)}
                >
                  {t("冲突处采用最新修改", "Use latest changes where edits conflict")}
                </button>
                <button
                  className="product-button"
                  type="button"
                  onClick={() => applyRecovery(true)}
                >
                  {t("冲突处保留我的修改", "Keep my changes where edits conflict")}
                </button>
              </>
            ) : (
              <button className="product-button" type="button" onClick={() => applyRecovery(false)}>
                {t("合并最新修订", "Merge latest revision")}
              </button>
            )}
          </div>
        )}
        <span style={{ flex: 1 }} />
        <button
          type="button"
          onClick={requestClose}
          style={{
            background: COLORS.page,
            border: `1px solid ${COLORS.border}`,
            borderRadius: 12.5,
            color: COLORS.text,
            height: 50,
            padding: "0 21px",
            fontSize: 17.5,
          }}
        >
          {t("取消", "Cancel")}
        </button>
        <button
          type="button"
          onClick={save}
          disabled={saving || stale}
          style={{
            background: COLORS.accent,
            borderRadius: 12.5,
            color: "var(--product-on-accent)",
            height: 50,
            padding: "0 21px",
            fontSize: 17.5,
            fontWeight: 600,
            opacity: saving ? 0.6 : 1,
          }}
        >
          {saving ? t("正在保存", "Saving…") : t("保存团队", "Save team")}
        </button>
      </footer>

      {/* 删除预览 */}
      {deletePreview?.ok && (
        <div
          role="alertdialog"
          aria-label={t("删除预览", "Delete preview")}
          style={{
            position: "fixed",
            inset: 0,
            background: "var(--product-backdrop)",
            display: "grid",
            placeItems: "center",
            zIndex: 60,
          }}
        >
          <div
            style={{
              background: COLORS.card,
              border: `1px solid ${COLORS.border}`,
              borderRadius: 14,
              padding: 32,
              width: 560,
              maxHeight: "80vh",
              overflow: "auto",
            }}
          >
            <h3 style={{ margin: "0 0 8px", fontSize: 23, fontWeight: 600 }}>
              {t("删除「{name}」", "Delete “{name}”", { name: deletePreview.preview.nodeName })}
            </h3>
            <p style={{ color: COLORS.muted, fontSize: 15, margin: "0 0 16px" }}>
              {t(
                "确认后在草稿中移除节点和相关边；已有任务的运行快照保留。",
                "Confirming removes the node and its edges from the draft; run snapshots of existing tasks are kept.",
              )}
            </p>
            {deletePreview.preview.descendants.length > 0 && (
              <>
                <p style={{ fontSize: 15, color: COLORS.muted, margin: "0 0 6px" }}>
                  {t("受影响下属：", "Affected child nodes:")}
                </p>
                <ul style={{ margin: "0 0 12px", paddingLeft: 20, fontSize: 17.5 }}>
                  {deletePreview.preview.descendants.map((d) => (
                    <li key={d.id} style={{ display: "flex", gap: 12, alignItems: "center" }}>
                      <span>{d.name}</span>
                      <label
                        style={{
                          color: COLORS.muted,
                          fontSize: 15,
                          display: "inline-flex",
                          gap: 6,
                          alignItems: "center",
                        }}
                      >
                        <input
                          type="checkbox"
                          aria-label={t("一并删除 {name}", "Also delete {name}", { name: d.name })}
                          checked={deleteCascade[d.id] === true}
                          onChange={(e) =>
                            setDeleteCascade((c) => ({ ...c, [d.id]: e.target.checked }))
                          }
                        />
                        {t("一并删除", "Also delete")}
                      </label>
                    </li>
                  ))}
                </ul>
                {orphans.length > 0 && (
                  <p style={{ color: COLORS.muted, fontSize: 15, margin: "0 0 12px" }}>
                    {t(
                      "孤立下属须改挂到相邻上层节点，或勾选一并删除。",
                      "Choose a new parent on the adjacent level for each orphaned node, or select it for deletion.",
                    )}
                  </p>
                )}
                {orphans.map((node) => (
                  <div key={node.id} style={{ marginBottom: 12 }}>
                    <label htmlFor={`rehome-${node.id}`} style={labelStyle}>
                      {t("「{name}」改挂到", "Move {name} under", { name: node.name })}
                    </label>
                    <select
                      id={`rehome-${node.id}`}
                      value={rehomeByNode[node.id] ?? ""}
                      onChange={(event) =>
                        setRehomeByNode({ ...rehomeByNode, [node.id]: event.target.value })
                      }
                      style={inputStyle}
                    >
                      <option value="">{t("请选择新上级", "Select a new parent")}</option>
                      {rehomeCandidates(node.id).map((parent) => (
                        <option key={parent.id} value={parent.id}>
                          {parent.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </>
            )}
            {(() => {
              const removedRules = draft.nodes.flatMap((node) =>
                node.reviewRules.filter(
                  (rule) => removedIds.has(node.id) || removedIds.has(rule.reviewerNodeId),
                ),
              );
              const references = workflowReferences?.filter((workflow) =>
                workflow.nodeIds.some((id) => removedIds.has(id)),
              );
              const workflows =
                references?.length ??
                [...removedIds].reduce((sum, id) => sum + (workflowUsageByNode[id] ?? 0), 0);
              return (
                <>
                  {removedRules.length > 0 && (
                    <p style={{ color: COLORS.muted, fontSize: 15, margin: "0 0 12px" }}>
                      {t(
                        "将移除 {count} 条评审规则（{rules}）。",
                        "This removes {count} review rules ({rules}).",
                        {
                          count: removedRules.length,
                          rules: removedRules.map((rule) => rule.taskType).join(t("、", ", ")),
                        },
                      )}
                    </p>
                  )}
                  {workflows > 0 && (
                    <div style={{ color: COLORS.muted, fontSize: 15, margin: "0 0 12px" }}>
                      <p>
                        {t(
                          "影响 {count} 个任务工作流，修订流程后方可继续派发。",
                          "Revise the {count} affected workflows before dispatching them again.",
                          { count: workflows },
                        )}
                      </p>
                      {references && (
                        <ul>
                          {references.map((workflow) => (
                            <li key={`${workflow.projectId}/${workflow.id}`}>
                              {t("{name}（{project}）", "{name} ({project})", {
                                name: workflow.name,
                                project: workflow.projectName,
                              })}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </>
              );
            })()}
            <div style={{ display: "flex", gap: 12, justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={() => setDeletePreview(null)}
                style={{
                  background: COLORS.page,
                  border: `1px solid ${COLORS.border}`,
                  borderRadius: 12.5,
                  color: COLORS.text,
                  height: 45,
                  padding: "0 17px",
                  fontSize: 17.5,
                }}
              >
                {t("取消", "Cancel")}
              </button>
              <button
                type="button"
                onClick={confirmDelete}
                disabled={unresolvedOrphans}
                style={{
                  opacity: unresolvedOrphans ? 0.6 : 1,
                  background: "var(--product-danger)",
                  borderRadius: 12.5,
                  color: "var(--product-on-danger)",
                  height: 45,
                  padding: "0 17px",
                  fontSize: 17.5,
                  fontWeight: 600,
                }}
              >
                {t("确认删除", "Confirm delete")}
              </button>
            </div>
          </div>
        </div>
      )}

      {importOpen && !importPreview && (
        <ProductModal title={t("导入 YAML", "Import YAML")} onClose={closeImport}>
          <input
            type="file"
            aria-label={t("选择 YAML 文件", "Choose a YAML file")}
            accept=".yaml,.yml,.txt"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (file) setImportText(await file.text());
            }}
            style={{ color: COLORS.muted, marginBottom: 12, display: "block" }}
          />
          <textarea
            aria-label={t("导入 YAML 内容", "YAML to import")}
            rows={6}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            style={{ ...inputStyle, font: "400 15px ui-monospace, monospace", borderRadius: 10 }}
          />
          {importIssues.length > 0 && (
            <ul
              aria-label={t("导入错误", "Import errors")}
              style={{ color: COLORS.danger, fontSize: 15, margin: "12px 0 0", paddingLeft: 20 }}
            >
              {importIssues.map((issue) => (
                <li key={`${issue.field}-${issue.message}`}>
                  {issue.field}：{issue.message}
                </li>
              ))}
            </ul>
          )}
          <div style={{ display: "flex", gap: 12, marginTop: 12 }}>
            <button
              type="button"
              onClick={() => {
                // 解析与校验复用服务端同构适配器逻辑；失败保留原草稿。
                const parsed = parseImportedOrganization(importText, agentInstances);
                if (parsed.ok) {
                  setImportIssues([]);
                  setImportPreview({ organization: parsed.organization, team: parsed.team });
                } else {
                  setImportPreview(null);
                  setImportIssues(parsed.issues);
                }
              }}
              style={{
                background: COLORS.page,
                border: `1px solid ${COLORS.border}`,
                borderRadius: 12.5,
                color: COLORS.text,
                height: 45,
                padding: "0 17px",
                fontSize: 17.5,
                fontWeight: 500,
              }}
            >
              {t("解析并预览", "Parse and preview")}
            </button>
            <button
              type="button"
              onClick={closeImport}
              style={{
                background: COLORS.page,
                border: `1px solid ${COLORS.border}`,
                borderRadius: 12.5,
                color: COLORS.text,
                height: 45,
                padding: "0 17px",
                fontSize: 17.5,
              }}
            >
              {t("取消", "Cancel")}
            </button>
          </div>
        </ProductModal>
      )}
      {importPreview && (
        <ProductModal
          title={t("导入预览", "Import preview")}
          onClose={() => setImportPreview(null)}
        >
          <ul style={{ margin: 0, paddingLeft: 20, fontSize: 17.5 }}>
            <li>{t("团队名称：{name}", "Team name: {name}", { name: importPreview.team.name })}</li>
            <li>
              {t("节点数：{before} → {after}", "Nodes: {before} → {after}", {
                before: draft.nodes.length,
                after: importPreview.organization.nodes.length,
              })}
            </li>
            <li>
              {t(
                "需重新绑定人员或 Agent 的节点：{count} 个",
                "Nodes that need people or agents rebound: {count}",
                {
                  count: importPreview.organization.nodes.filter((node) => !node.assignee).length,
                },
              )}
            </li>
          </ul>
          <div style={{ display: "flex", gap: 12, justifyContent: "flex-end", marginTop: 20 }}>
            <button
              type="button"
              onClick={() => setImportPreview(null)}
              style={{
                background: COLORS.page,
                border: `1px solid ${COLORS.border}`,
                borderRadius: 12.5,
                color: COLORS.text,
                height: 45,
                padding: "0 17px",
                fontSize: 17.5,
              }}
            >
              {t("取消", "Cancel")}
            </button>
            <button
              type="button"
              onClick={() => {
                setDraft(importPreview.organization);
                setParentLayerHints(organizationLayers(importPreview.organization));
                setRuleDrafts({});
                setTeamName(importPreview.team.name);
                setTeamDescription(importPreview.team.description);
                setSelectedId(null);
                setImportPreview(null);
                setImportOpen(false);
                setIssues([]);
              }}
              style={{
                background: COLORS.accent,
                borderRadius: 12.5,
                color: "var(--product-on-accent)",
                height: 45,
                padding: "0 17px",
                fontSize: 17.5,
                fontWeight: 600,
              }}
            >
              {t("应用到草稿", "Apply to draft")}
            </button>
          </div>
        </ProductModal>
      )}
      {exportText !== undefined && (
        <ProductModal
          title={t("导出 YAML", "Export YAML")}
          onClose={() => setExportText(undefined)}
        >
          <textarea
            aria-label={t("导出 YAML", "Export YAML")}
            rows={10}
            value={exportText}
            readOnly
            style={inputStyle}
          />
          <button type="button" className="product-button" onClick={() => downloadYaml(exportText)}>
            {t("下载 YAML", "Download YAML")}
          </button>
        </ProductModal>
      )}

      {/* 退出守卫 */}
      {exitGuard && (
        <div
          role="alertdialog"
          aria-label={t("未保存的修改", "Unsaved changes")}
          style={{
            position: "fixed",
            inset: 0,
            background: "var(--product-backdrop)",
            display: "grid",
            placeItems: "center",
            zIndex: 70,
          }}
        >
          <div
            style={{
              background: COLORS.card,
              border: `1px solid ${COLORS.border}`,
              borderRadius: 14,
              padding: 32,
              width: 460,
            }}
          >
            <h3 style={{ margin: "0 0 12px", fontSize: 23, fontWeight: 600 }}>
              {t("未保存的修改", "Unsaved changes")}
            </h3>
            <p style={{ color: COLORS.muted, fontSize: 15, margin: "0 0 20px" }}>
              {t(
                "组织草稿尚未保存，离开将放弃这些修改。",
                "The organization draft is not saved. Leaving now discards these changes.",
              )}
            </p>
            <div style={{ display: "flex", gap: 12, justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={() => setExitGuard(false)}
                style={{
                  background: COLORS.page,
                  border: `1px solid ${COLORS.border}`,
                  borderRadius: 12.5,
                  color: COLORS.text,
                  height: 45,
                  padding: "0 17px",
                  fontSize: 17.5,
                }}
              >
                {t("继续编辑", "Continue editing")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setExitGuard(false);
                  onClose();
                }}
                style={{
                  background: "var(--product-danger)",
                  borderRadius: 12.5,
                  color: "var(--product-on-danger)",
                  height: 45,
                  padding: "0 17px",
                  fontSize: 17.5,
                  fontWeight: 600,
                }}
              >
                {t("放弃修改", "Discard changes")}
              </button>
            </div>
          </div>
        </div>
      )}
    </dialog>
  );
}

function NodeForm(props: {
  node: OrgNode;
  draft: OrganizationDraft;
  layers: Map<string, number>;
  people: PersonRef[];
  agentInstances: AgentInstanceRef[];
  parentCandidates: OrgNode[];
  availableTools: string[];
  availableModels: string[];
  issues: OrganizationIssue[];
  inputStyle: React.CSSProperties;
  labelStyle: React.CSSProperties;
  ruleDraft: string;
  ruleError: string | undefined;
  onRuleChange: (text: string) => void;
  onRuleBlur: () => void;
  onUpdate: (patch: Partial<OrgNode>) => void;
  textFields: React.ReactNode;
  onDelete: () => void;
}) {
  const {
    node,
    people,
    agentInstances,
    parentCandidates,
    availableTools,
    availableModels,
    issues,
    inputStyle,
    labelStyle,
    ruleDraft,
    ruleError,
    onRuleChange,
    onRuleBlur,
    onUpdate,
    onDelete,
  } = props;
  const isRoot = node.id === props.draft.rootNodeId;
  const t = useCopy();
  const ruleInputId = `rule-${node.id}`;

  return (
    <>
      <div style={{ display: "flex", alignItems: "center", marginBottom: 24 }}>
        <h2
          aria-label={t("岗位配置 · {name}", "Role settings · {name}", { name: node.name })}
          style={{ fontSize: 30, fontWeight: 600, margin: 0 }}
        >
          {t("岗位配置 · {name}", "Role settings · {name}", { name: node.name })}
        </h2>
        <span style={{ flex: 1 }} />
        {!isRoot && (
          <button
            type="button"
            onClick={onDelete}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 8,
              background: "none",
              border: "none",
              color: COLORS.danger,
              fontSize: 17.5,
              fontWeight: 500,
              cursor: "pointer",
            }}
          >
            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20">
              <path
                d="M4 6h12M8 6V4h4v2m-6 0 1 10h6l1-10"
                stroke="currentColor"
                strokeWidth="1.5"
                fill="none"
              />
            </svg>
            {t("删除", "Delete")}
          </button>
        )}
      </div>

      <div className="organization-role-fields">
        <div>
          <label htmlFor={`name-${node.id}`} style={labelStyle}>
            {t("名称", "Name")}
          </label>
          <input
            id={`name-${node.id}`}
            aria-label={t("名称", "Name")}
            value={node.name}
            onChange={(e) => onUpdate({ name: e.target.value })}
            style={inputStyle}
          />
        </div>
        <div>
          <label htmlFor={`type-${node.id}`} style={labelStyle}>
            {t("类型", "Type")}
          </label>
          <select
            id={`type-${node.id}`}
            aria-label={t("类型", "Type")}
            value={node.type}
            onChange={(e) => onUpdate({ type: e.target.value as OrgNode["type"] })}
            style={inputStyle}
          >
            <option value="role">{t("岗位", "Role")}</option>
            <option value="capability">{t("能力", "Capability")}</option>
          </select>
        </div>
        <div>
          <label htmlFor={`assignee-${node.id}`} style={labelStyle}>
            {t("执行者", "Assignee")}
          </label>
          <select
            id={`assignee-${node.id}`}
            aria-label={t("执行者", "Assignee")}
            value={
              node.assignee
                ? node.assignee.kind === "person"
                  ? `person:${node.assignee.personId}`
                  : `agent:${node.assignee.instanceId}`
                : ""
            }
            onChange={(e) => {
              const value = e.target.value;
              onUpdate({
                assignee:
                  value === ""
                    ? null
                    : value.startsWith("person:")
                      ? { kind: "person", personId: value.slice(7) }
                      : { kind: "agent", instanceId: value.slice(6) },
              });
            }}
            style={inputStyle}
          >
            <option value="">{t("未绑定", "Unassigned")}</option>
            {people.map((p) => (
              <option key={p.id} value={`person:${p.id}`}>
                {t("人员 · {name}", "Person · {name}", { name: p.name })}
              </option>
            ))}
            {agentInstances.map((a) => (
              <option key={a.id} value={`agent:${a.id}`}>
                Agent · {a.name}
                {a.available ? "" : t("（不可用）", " (unavailable)")}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor={`parents-${node.id}`} style={labelStyle}>
            {isRoot
              ? t("汇报给（根节点）", "Reports to (root node)")
              : t("汇报给（可多选相邻上层）", "Reports to (multi-select the level above)")}
          </label>
          {isRoot ? (
            <input
              id={`parents-${node.id}`}
              aria-label={t("汇报给", "Reports to")}
              value={t("无（根节点）", "None (root node)")}
              readOnly
              style={{ ...inputStyle, color: COLORS.muted }}
            />
          ) : (
            <select
              id={`parents-${node.id}`}
              aria-label={t("汇报给", "Reports to")}
              multiple
              value={node.parentIds}
              onChange={(e) =>
                onUpdate({ parentIds: Array.from(e.target.selectedOptions).map((o) => o.value) })
              }
              style={{ ...inputStyle, height: 50 }}
            >
              {parentCandidates.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                </option>
              ))}
            </select>
          )}
        </div>
        <div>
          <label htmlFor={`duty-${node.id}`} style={labelStyle}>
            {t("职责", "Responsibilities")}
          </label>
          <input
            id={`duty-${node.id}`}
            aria-label={t("职责", "Responsibilities")}
            value={node.responsibility}
            onChange={(e) => onUpdate({ responsibility: e.target.value })}
            style={inputStyle}
          />
        </div>
        <div>
          <label htmlFor={ruleInputId} style={labelStyle}>
            {t("评审规则", "Review rules")}
          </label>
          <input
            id={ruleInputId}
            aria-label={t("评审规则", "Review rules")}
            aria-invalid={ruleError !== undefined}
            aria-describedby={ruleError ? `${ruleInputId}-error` : undefined}
            value={ruleDraft}
            onChange={(e) => onRuleChange(e.target.value)}
            onBlur={onRuleBlur}
            style={inputStyle}
          />
          <p style={{ color: COLORS.muted, fontSize: 15, margin: "6px 0 0" }}>
            {t("例如：简历审核 → HR 总管 必审", "Example: Resume screening → HR manager 必审")}
          </p>
          {ruleError && (
            <p
              id={`${ruleInputId}-error`}
              style={{ color: COLORS.danger, fontSize: 15, margin: "6px 0 0" }}
            >
              {ruleError}
            </p>
          )}
        </div>
      </div>

      {props.textFields}

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))",
          gap: 24,
          marginTop: 24,
        }}
      >
        <div>
          <span style={labelStyle}>{t("工具", "Tools")}</span>
          <details>
            <summary aria-label={t("工具策略", "Tool policy")} style={inputStyle}>
              {node.tools === null
                ? t("提供方默认", "Provider defaults")
                : node.tools.join(t("、", ", ")) || t("无工具", "No tools")}
            </summary>
            <div className="organization-tool-policy">
              <label htmlFor={`tool-policy-${node.id}`} style={labelStyle}>
                {t("工具策略", "Tool policy")}
              </label>
              <select
                id={`tool-policy-${node.id}`}
                aria-label={t("工具策略", "Tool policy")}
                value={node.tools === null ? "provider-default" : "allowlist"}
                onChange={(event) =>
                  onUpdate({ tools: event.target.value === "provider-default" ? null : [] })
                }
                style={inputStyle}
              >
                <option value="allowlist">
                  {t("工具白名单（留空表示无工具）", "Tool allowlist (empty means no tools)")}
                </option>
                <option value="provider-default">
                  {t("提供方默认（不限制工具）", "Provider default (no tool restrictions)")}
                </option>
              </select>
              <label htmlFor={`tools-${node.id}`} style={labelStyle}>
                {t("工具", "Tools")}
              </label>
              <select
                id={`tools-${node.id}`}
                aria-label={t("工具", "Tools")}
                multiple
                value={node.tools ?? []}
                disabled={node.tools === null}
                onChange={(e) =>
                  onUpdate({ tools: Array.from(e.target.selectedOptions).map((o) => o.value) })
                }
                style={{ ...inputStyle, height: 50 }}
              >
                {availableTools.map((tool) => (
                  <option key={tool} value={tool}>
                    {tool}
                  </option>
                ))}
              </select>
              <p style={{ color: COLORS.muted, fontSize: 13 }}>
                {node.tools === null
                  ? t(
                      "使用提供方默认工具权限，不保证无工具执行。",
                      "Uses the provider's default tool permissions. Tool-free execution is not guaranteed.",
                    )
                  : node.tools.length === 0
                    ? t("无工具（空白名单）", "No tools (empty allowlist)")
                    : t(
                        "仅允许所选工具。提供方无法强制执行白名单时拒绝运行。",
                        "Only the selected tools are allowed. Dispatches are rejected when the provider cannot enforce the allowlist.",
                      )}
              </p>
            </div>
          </details>
        </div>
        <div>
          <label htmlFor={`token-${node.id}`} style={labelStyle}>
            Token
          </label>
          <input
            id={`token-${node.id}`}
            aria-label="Token"
            inputMode="numeric"
            value={node.tokenLimit ?? ""}
            onChange={(e) => {
              const raw = e.target.value;
              onUpdate({ tokenLimit: raw === "" ? null : Number(raw) });
            }}
            style={inputStyle}
          />
        </div>
        <div>
          <span style={labelStyle}>{t("模型", "Models")}</span>
          <details>
            <summary aria-label={t("模型", "Models")} style={inputStyle}>
              {node.models.join(t("、", ", ")) || t("未选择", "Not selected")}
            </summary>
            <label htmlFor={`models-${node.id}`} style={labelStyle}>
              {t("模型", "Models")}
            </label>
            <select
              id={`models-${node.id}`}
              aria-label={t("模型", "Models")}
              multiple
              value={node.models}
              onChange={(e) =>
                onUpdate({ models: Array.from(e.target.selectedOptions).map((o) => o.value) })
              }
              style={{ ...inputStyle, height: 50 }}
            >
              {availableModels.map((model) => (
                <option key={model} value={model}>
                  {model}
                </option>
              ))}
            </select>
          </details>
        </div>
      </div>

      {issues.length > 0 && (
        <ul
          aria-label={t("节点校验问题", "Node validation issues")}
          style={{ color: COLORS.danger, fontSize: 15, margin: "16px 0 0", paddingLeft: 20 }}
        >
          {issues.map((issue) => (
            <li key={`${issue.code}-${issue.message}`}>{issue.message}</li>
          ))}
        </ul>
      )}
    </>
  );
}
