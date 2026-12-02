export const boards = [
  {
    id: "01-01-team-home",
    route: "#/",
    ready: ".product-team-card",
    anchors: [
      ["顶部导航", ".product-nav"],
      ["团队与项目统计", ".product-stats"],
      ["团队列表", ".product-team-grid"],
    ],
  },
  {
    id: "01-02-organization",
    route: "#/",
    dialog: "organization",
    ready: ".organization-dialog",
    anchors: [
      ["顶部导航", ".organization-dialog header"],
      ["组织汇报关系图", '.organization-dialog [data-role="canvas"]'],
      ["所选岗位配置", '.organization-dialog [data-role="node-form"]'],
      ["岗位提示词 / Markdown 预览", ".organization-dialog .organization-prompt-preview"],
    ],
  },
  {
    id: "02-01-project-detail",
    route: "#/projects/recruiting",
    ready: ".product-workflow-grid article",
    anchors: [
      ["顶部导航", ".product-nav"],
      ["项目助手与任务清单", ".product-detail-grid"],
      ["任务工作流目录", ".product-workflows"],
    ],
  },
  {
    id: "02-02-project-settings",
    route: "#/projects/recruiting/settings",
    ready: ".product-project-form",
    anchors: [
      ["顶部导航", ".product-nav"],
      ["项目设置表单", ".product-project-form"],
    ],
  },
  {
    id: "03-01-workflow-editor",
    route: "#/projects/recruiting/workflows/resume/versions/1",
    ready: ".wb-step-config",
    selectStep: true,
    anchors: [
      ["顶部导航", ".product-nav"],
      ["任务说明与参与成员", ".wb-description-panel"],
      ["工作流步骤与依赖图", ".wb-canvas-panel"],
      ["步骤提示词 / 多行编辑器", ".wb-prompt-editor"],
    ],
    typography: [["配置任务工作流", ".wb-title-row h1"]],
  },
  {
    id: "03-02-dispatch",
    from: "#/projects/recruiting/tasks/task-1",
    route: "#/projects/recruiting/workflows/resume/versions/1/dispatch",
    ready: ".product-dispatch-modal",
    anchors: [
      ["顶部导航", ".product-nav"],
      ["简历审核派发表单", ".product-dispatch-modal"],
    ],
  },
  {
    id: "04-01-task-detail",
    route: "#/projects/recruiting/tasks/task-1",
    ready: ".workbench-task-detail [data-step-id]",
    taskDetail: true,
    anchors: [
      ["顶部导航", ".product-nav"],
      ["执行步骤依赖图", ".task-step-graph"],
      ["步骤 / 明确岗位审核标准", '.task-step-graph [data-step-id="step-standards"]'],
      ["步骤 / 初审简历", '.task-step-graph [data-step-id="step-review"]'],
      ["步骤 / 汇总待核实项", '.task-step-graph [data-step-id="step-summary"]'],
      ["步骤 / 复核审核建议", '.task-step-graph [data-step-id="step-recheck"]'],
    ],
  },
  {
    id: "05-01-agent-pi",
    route: "#/projects/recruiting/workflows/resume/versions/1",
    dialog: "agents",
    provider: "Pi",
    selectStep: true,
    ready: ".agent-connections-dialog",
    anchors: [
      ["顶部导航", ".product-nav"],
      ["Agent 连接设置弹窗", ".agent-connections-dialog"],
      ["本机 Agent 列表", ".agent-connections-sidebar"],
      ["pi", '.agent-connections-dialog input[aria-label="可执行文件"]'],
    ],
  },
  {
    id: "05-02-agent-codex",
    route: "#/projects/recruiting/workflows/resume/versions/1",
    dialog: "agents",
    provider: "Codex",
    selectStep: true,
    ready: ".agent-connections-dialog",
    anchors: [
      ["顶部导航", ".product-nav"],
      ["Agent 连接设置弹窗", ".agent-connections-dialog"],
      ["本机 Agent 列表", ".agent-connections-sidebar"],
      ["codex", '.agent-connections-dialog input[aria-label="可执行文件"]'],
    ],
  },
  {
    id: "05-03-agent-claude",
    route: "#/projects/recruiting/workflows/resume/versions/1",
    dialog: "agents",
    provider: "Claude",
    selectStep: true,
    ready: ".agent-connections-dialog",
    anchors: [
      ["顶部导航", ".product-nav"],
      ["Agent 连接设置弹窗", ".agent-connections-dialog"],
      ["本机 Agent 列表", ".agent-connections-sidebar"],
      ["claude", '.agent-connections-dialog input[aria-label="可执行文件"]'],
    ],
  },
];

// Preserve the original design export manifest for historical reference audits.
export const activeBoards = boards
  .filter(({ id }) => id !== "03-01-workflow-editor" && id !== "03-02-dispatch")
  .map((board) => {
    if (board.dialog === "agents")
      return { ...board, route: "#/projects/recruiting", selectStep: false };
    if (board.id === "02-01-project-detail")
      return {
        ...board,
        ready: ".product-project-task-card",
        anchors: board.anchors.filter(([, selector]) => selector !== ".product-workflows"),
      };
    return board;
  });
