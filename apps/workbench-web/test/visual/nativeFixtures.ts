import * as SecureRandom from "effect/crypto/SecureRandom";
import { AgentConnections } from "../../../../packages/workbench-core/src/agents/application/AgentConnections.ts";
import type { AgentInstance } from "../../../../packages/workbench-core/src/agents/domain/AgentAvailability";
import { createWorkflowService } from "../../../../packages/workbench-core/src/workflow/service.ts";
import { createMemoryWorkflowStore } from "../../../../packages/workbench-core/src/workflow/store.ts";
import type {
  TeamGraphSnapshot,
  WorkflowDraft,
  WorkflowVersionRecord,
} from "../../../../packages/workbench-contracts/src/workflow/types";
import type { ProjectActivity } from "../../../../packages/workbench-contracts/src/projectActivity";
import { nativeOrganization } from "./nativeOrganization.ts";

export async function createNativeFixtures() {
  const organization = nativeOrganization();
  const memberOrder = [
    "hr",
    "od",
    "td",
    "recruit",
    "cb",
    "er",
    "culture",
    "ssc",
    "ta",
    "onboard",
    "payroll",
    "benefit",
  ];
  const graph: TeamGraphSnapshot = {
    teamId: "hr",
    teamName: "HR 团队",
    revision: 1,
    nodes: [...organization.nodes]
      .sort((left, right) => memberOrder.indexOf(left.id) - memberOrder.indexOf(right.id))
      .map((node) => ({
        id: node.id,
        name: node.name,
        parents: node.parentIds,
        binding:
          node.id === "hr"
            ? { kind: "human", personName: "HR 总管" }
            : node.assignee?.kind === "agent"
              ? {
                  kind: "agent",
                  instanceId: node.assignee.instanceId,
                  agentName: node.id === "od" ? "claude" : "codex",
                }
              : null,
        tools: "读取文件",
        tokens: 8000,
        model: "Claude Sonnet",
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
            {
              name: "ANTHROPIC_AUTH_TOKEN",
              value: "visual-fixture-not-a-credential",
              secret: true,
            },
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
  const description =
    "我想审核一批研发岗简历。请整理每份简历和岗位要求的匹配依据，再由 HR 总管复核";
  const draft: WorkflowDraft = {
    id: "resume",
    revision: 1,
    name: "简历审核",
    description,
    status: "confirmed",
    inputFields: [
      {
        key: "position",
        label: "岗位",
        kind: "shortText",
        required: true,
        description: "例如：产品经理",
      },
      {
        key: "requirements",
        label: "岗位要求",
        kind: "longText",
        required: true,
        description: "例如：按需求调研、产品规划、跨团队协作三个方向评估。",
      },
      {
        key: "resumes",
        label: "待审核简历",
        kind: "file",
        required: true,
        description: "上传待审核的简历",
      },
    ],
    deliverable: "经复核的审核建议",
    memberIds: ["od", "recruit"],
    baseVersionNumber: null,
    lastConfirmedVersionNumber: 1,
    lastConfirmedRevision: 1,
    steps: [
      {
        id: "prepare",
        title: "明确岗位审核标准",
        ownerId: "od",
        mode: "execution",
        dependsOn: [],
        position: { x: 0, y: 109 },
      },
      {
        id: "screen",
        title: "初审简历",
        ownerId: "recruit",
        mode: "execution",
        dependsOn: ["prepare"],
        position: { x: 455, y: 0 },
      },
      {
        id: "summary",
        title: "汇总待核实项",
        ownerId: "recruit",
        mode: "execution",
        dependsOn: ["prepare"],
        position: { x: 455, y: 218 },
      },
      {
        id: "review",
        title: "复核审核建议",
        ownerId: "hr",
        mode: "humanReview",
        dependsOn: ["screen", "summary"],
        position: { x: 910, y: 109 },
      },
    ].map((step) => ({
      ...step,
      mode: step.mode as "execution" | "humanReview",
      config: {
        prompt: step.id === "prepare" ? "根据岗位要求拆解可核对审核标准。" : description,
        inputRefs: [{ kind: "dispatch" as const, fieldKey: "position" }],
        outputKey: step.id,
        outputLabel: step.id === "prepare" ? "岗位审核标准" : "审核结果",
        tools: "读取文件",
        tokens: 6000,
        model: "Claude Sonnet",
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

  const activity: ProjectActivity = {
    tasks: ["已完成", "待评审", "已完成"].map((statusLabel, index) => ({
      kind: "manual",
      plan: null,
      id: `task-${index + 1}`,
      title: ["产品经理岗简历审核", "产品经理岗简历审核", "研发岗简历审核"][index]!,
      status: index === 1 ? "waiting_review" : "completed",
      statusLabel,
      hasOpenReview: index === 1,
      pendingReviews: index === 1 ? [{ stepId: "review", attempt: 1 }] : [],
      workflow: { id: index === 2 ? "resume2" : "resume", version: "1", name: draft.name },
    })),
    workflows: [draft.name, "新人入职清单", draft.name].map((name, index) => ({
      id: `resume${index || ""}`,
      version: "1",
      name,
      description: [
        "让 OD 明确岗位审核标准，招聘并行初审简历、汇总待核实项，再交 HR 总管复核。",
        "SSC 入转调离准备入职材料，社保公积金完成登记，HR 总管确认。",
        description,
      ][index]!,
      state: index === 1 ? "draft" : "confirmed",
    })),
  };
  for (const workflow of activity.workflows.filter((entry) => entry.id !== draft.id)) {
    await store.saveDraft({
      ...draft,
      id: workflow.id,
      name: workflow.name,
      description: workflow.description,
      status: workflow.state === "draft" ? "draft" : "confirmed",
    });
    if (workflow.state === "confirmed")
      await store.appendVersion({
        ...version,
        workflowId: workflow.id,
        name: workflow.name,
        description: workflow.description,
      });
  }
  return { agents, graph, draft, version, workflows, store, activity };
}
