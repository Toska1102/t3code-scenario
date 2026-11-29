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
    anchors: [["顶部导航", ".organization-dialog header"]],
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
    ],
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
    anchors: [["顶部导航", ".product-nav"]],
  },
  {
    id: "05-01-agent-pi",
    route: "#/projects/recruiting/workflows/resume/versions/1",
    dialog: "agents",
    provider: "Pi",
    ready: ".agent-connections-dialog",
    anchors: [
      ["顶部导航", ".product-nav"],
      ["Agent 连接设置弹窗", ".agent-connections-dialog"],
    ],
  },
  {
    id: "05-02-agent-codex",
    route: "#/projects/recruiting/workflows/resume/versions/1",
    dialog: "agents",
    provider: "Codex",
    ready: ".agent-connections-dialog",
    anchors: [
      ["顶部导航", ".product-nav"],
      ["Agent 连接设置弹窗", ".agent-connections-dialog"],
    ],
  },
  {
    id: "05-03-agent-claude",
    route: "#/projects/recruiting/workflows/resume/versions/1",
    dialog: "agents",
    provider: "Claude",
    ready: ".agent-connections-dialog",
    anchors: [
      ["顶部导航", ".product-nav"],
      ["Agent 连接设置弹窗", ".agent-connections-dialog"],
    ],
  },
];
