import * as SecureRandom from "effect/crypto/SecureRandom";
import { createRoot } from "react-dom/client";
import { AgentConnections } from "../../../../packages/workbench-core/src/agents/application/AgentConnections";
import type { AgentInstance } from "../../../../packages/workbench-core/src/agents/domain/AgentAvailability";
import { boardOrganization } from "../../../../packages/workbench-core/src/teams/organization/organization.fixture";
import { createWorkflowService } from "../../../../packages/workbench-core/src/workflow/service";
import { createMemoryWorkflowStore } from "../../../../packages/workbench-core/src/workflow/store";
import type {
  TeamGraphSnapshot,
  WorkflowDraft,
  WorkflowVersionRecord,
} from "../../../../packages/workbench-contracts/src/workflow/types";
import { ProductApp } from "../../src/projects/ProductApp";
import type { ProductMounts } from "../../src/projects/productMounts";
import { RootGoalTask } from "../../src/projects/RootGoalTask";
import { WorkflowEditor } from "../../src/workflows/WorkflowEditor";
import { DispatchDialog } from "../../src/workflows/DispatchDialog";
import { WorkbenchSession } from "../../src/WorkbenchSession";
import "../../src/session.css";

const organization = boardOrganization();
const graph: TeamGraphSnapshot = {
  teamId: "hr",
  teamName: "HR 团队",
  revision: 1,
  nodes: organization.nodes.map((node) => ({
    id: node.id,
    name: node.name,
    parents: node.parentIds,
    binding:
      node.id === "hr"
        ? { kind: "human", personName: "王敏" }
        : { kind: "agent", instanceId: "codex-1", agentName: "Codex" },
    tools: "文件读取",
    tokens: 32000,
    model: "gpt-5.4",
    reviewRules: [],
  })),
};
let instances: AgentInstance[] = (
  [
    ["pi", "Pi", "unauthenticated"],
    ["codex", "Codex", "authenticated"],
    ["claude-code", "Claude Code", "authenticated"],
  ] as const
).map(([provider, displayName, authState]) => ({
  instanceId: provider === "claude-code" ? "claude-1" : `${provider}-1`,
  provider,
  displayName,
  authState,
  enabled: true,
  isDefault: provider === "codex",
  sourceLabel:
    provider === "pi"
      ? "v1.6.0 · 本机 CLI"
      : provider === "codex"
        ? "本机 CLI · 默认实例"
        : "v2.1.332 · 自定义端点",
  launch: {
    executable: provider === "claude-code" ? "claude" : provider,
    args: "",
    configDir: provider === "codex" ? "~/.codex" : provider === "claude-code" ? "~/.claude" : "",
  },
  envVars:
    provider === "claude-code"
      ? [
          { name: "ANTHROPIC_BASE_URL", value: "https://api.example.com", secret: false },
          { name: "ANTHROPIC_API_KEY", value: "visual-fixture-not-a-credential", secret: true },
        ]
      : [],
  lastCheck: {
    checkedAt: `2026-11-29T02:${provider === "pi" ? "38" : provider === "codex" ? "40" : "42"}:00Z`,
    status: provider === "pi" ? "unauthenticated" : "available",
    message:
      provider === "pi"
        ? "CLI 已找到，等待认证。完成提供方登录后重新检测。AgentTrail 扩展状态单独检查。"
        : provider === "codex"
          ? "app-server 已就绪，可以用于新任务。"
          : "自定义 API 端点已连接，可以用于新任务。",
  },
  models: (provider === "pi"
    ? []
    : provider === "codex"
      ? ["GPT-5.4"]
      : ["Claude Sonnet", "Claude Opus", "审阅模型"]
  ).map((label, index) => ({
    id: provider === "codex" ? "gpt-5.4" : ["claude-sonnet", "claude-opus", "review"][index]!,
    label,
    source: index === 2 ? ("custom" as const) : ("discovered" as const),
    verified: index !== 2,
    enabled: index === 0,
    favorite: false,
  })),
}));
const agents = new AgentConnections({
  store: {
    load: async () => structuredClone(instances),
    save: async (next) => {
      instances = structuredClone(next);
    },
  },
});
const description = "我想审核一批研发岗简历。请整理每份简历和岗位要求的匹配依据，再由 HR 总管复核";
const draft: WorkflowDraft = {
  id: "resume",
  revision: 1,
  name: "研发岗简历审核",
  description,
  status: "draft",
  inputFields: [
    {
      key: "position",
      label: "岗位名称",
      kind: "shortText",
      required: true,
      description: "填写本次审核的岗位",
    },
    {
      key: "requirements",
      label: "岗位要求",
      kind: "longText",
      required: true,
      description: "填写能力要求和筛选标准",
    },
    {
      key: "resumes",
      label: "简历文件",
      kind: "file",
      required: true,
      description: "上传待审核的简历",
    },
  ],
  deliverable: "简历审核报告",
  memberIds: ["recruit"],
  baseVersionNumber: null,
  lastConfirmedVersionNumber: 1,
  lastConfirmedRevision: 1,
  steps: [
    {
      id: "prepare",
      title: "整理岗位要求",
      ownerId: "recruit",
      mode: "execution",
      dependsOn: [],
      position: { x: 0, y: 140 },
    },
    {
      id: "screen",
      title: "审核研发岗简历",
      ownerId: "recruit",
      mode: "execution",
      dependsOn: ["prepare"],
      position: { x: 280, y: 140 },
    },
    {
      id: "review",
      title: "HR 总管复核",
      ownerId: "hr",
      mode: "humanReview",
      dependsOn: ["screen"],
      position: { x: 560, y: 140 },
    },
  ].map((step) => ({
    ...step,
    mode: step.mode as "execution" | "humanReview",
    config: {
      prompt: description,
      inputRefs: [{ kind: "dispatch" as const, fieldKey: "position" }],
      outputKey: step.id,
      outputLabel: "审核结果",
      tools: "文件读取",
      tokens: 32000,
      model: "gpt-5.4",
    },
  })),
};
const version: WorkflowVersionRecord = {
  workflowId: draft.id,
  versionNumber: 1,
  name: draft.name,
  description,
  inputFields: draft.inputFields,
  deliverable: draft.deliverable,
  steps: draft.steps,
  confirmedAt: "2026-11-29T00:00:00Z",
  confirmedBy: "fixture",
};
const store = createMemoryWorkflowStore();
await store.saveDraft(draft);
await store.appendVersion(version);
const workflows = createWorkflowService({
  store,
  currentTeamGraph: async () => graph,
  newId: (prefix) => `${prefix}-${SecureRandom.uuidV4Unsafe()}`,
  now: () => "2026-11-29T00:00:00Z",
  actor: () => "fixture",
});
const mounts: ProductMounts = {
  agentGateway: agents,
  loadOrganizationReferences: async () => ({
    people: [{ id: "wang", name: "王敏" }],
    agentInstances: (await agents.getSnapshot()).instances.map((entry) => ({
      id: entry.instanceId,
      name: entry.displayName,
      available: entry.available,
    })),
    availableTools: ["文件读取"],
    availableModels: ["gpt-5.4"],
  }),
  loadProjectActivity: async () => ({
    tasks: ["待复核", "执行中", "已完成"].map((statusLabel, index) => ({
      kind: "manual",
      plan: null,
      id: `task-${index + 1}`,
      title: ["研发岗简历审核", "招聘需求整理", "候选人评估汇总"][index]!,
      statusLabel,
      needsReview: index === 0,
      workflow: { id: "resume", version: "1", name: draft.name },
    })),
    workflows: [draft.name, "招聘需求整理", "候选人评估"].map((name, index) => ({
      id: `resume${index || ""}`,
      version: "1",
      name,
      description,
      state: "confirmed",
    })),
  }),
  renderWorkflow: (context) => (
    <WorkflowEditor
      options={{
        draft,
        teamGraph: graph,
        versions: [version],
        showNavigation: false,
        project: { teamName: graph.teamName },
        agentSummary: { total: 3, available: 2 },
        operations: {
          saveDraft: workflows.saveDraft,
          confirmDraft: (current) => workflows.confirmDraft(current.id),
          generateSteps: (current) => workflows.generateSteps(current.id),
          listHistory: workflows.listHistory,
          startRevision: workflows.startRevision,
          loadDraft: workflows.loadDraft,
        },
        onBackToProject: context.onClose,
        onContinueDispatch: () =>
          context.navigate({
            page: "dispatch",
            projectId: context.project.id,
            workflowId: "resume",
            version: "1",
          }),
      }}
    />
  ),
  renderDispatch: (context) => (
    <>
      <RootGoalTask project={context.project} taskId="task-1" />
      <DispatchDialog
        version={version}
        tasks={["已完成", "执行中", "待复核"].map((statusLabel, index) => ({
          id: `task-${index + 1}`,
          title: draft.name,
          statusLabel,
        }))}
        onClose={context.onClose}
        onSubmit={async (input) => {
          const data = new FormData();
          data.append("requestId", input.requestId);
          data.append("workflowId", input.workflowId);
          data.append("versionNumber", String(input.versionNumber));
          for (const [key, value] of Object.entries(input.values)) data.append(key, value);
          const response = await fetch("/api/visual-dispatch", { method: "POST", body: data });
          if (!response.ok) throw new Error("派发失败");
          context.navigate({ page: "task", projectId: context.project.id, taskId: "task-1" });
        }}
      />
    </>
  ),
};
createRoot(document.getElementById("root")!).render(
  <WorkbenchSession
    initial={{ authenticated: true, sessionId: "isolated-visual-fixture", scopes: ["*"] }}
  >
    <ProductApp mounts={mounts} />
  </WorkbenchSession>,
);
