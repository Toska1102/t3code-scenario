import { describe, expect, it } from "vite-plus/test";

import { taskComposerContext } from "./taskComposerContext";

const organization = {
  id: "org",
  rootNodeId: "lead",
  nodes: [
    { id: "lead", name: "项目总监", type: "role", assignee: { kind: "agent" } },
    { id: "research", name: "研究员", type: "role", assignee: { kind: "agent" } },
    {
      id: "capability",
      name: "检索能力",
      type: "capability",
      assignee: { kind: "agent" },
    },
    {
      id: "reviewer",
      name: "评审人",
      type: "role",
      assignee: { kind: "person", personId: "u-1" },
    },
  ],
};

describe("task composer context", () => {
  it("reads the real root role and offers only roles an agent answers for", () => {
    const context = taskComposerContext({
      taskId: "task-1",
      title: "招聘运营 #1",
      steps: [],
      organization: organization as never,
    });
    expect(context.rootRole).toEqual({ id: "lead", name: "项目总监" });
    // The root keeps its own queue; `@` lists the other roles an agent answers for.
    // A capability node bound to an agent is not an addressable role.
    expect(context.roles).toEqual([{ id: "research", name: "研究员" }]);
    expect(context.task).toEqual({ taskId: "task-1", title: "招聘运营 #1" });
  });

  it("offers only the steps of this run, with their current attempt", () => {
    const context = taskComposerContext({
      taskId: "task-1",
      title: "招聘运营 #1",
      organization: organization as never,
      steps: [
        { id: "draft", title: "写初稿", attempt: 2, status: "succeeded", nodeId: "writer" },
        { stepId: "review", name: "初审", attempt: 1, status: "failed", nodeId: "checker" },
        { id: "gone", title: "已取消", attempt: 0, status: "cancelled" },
        { id: "unknown", title: "未开始", status: "pending" },
      ],
    });
    expect(context.steps).toEqual([
      { id: "draft", title: "写初稿", attempt: 2, status: "done", nodeId: "writer" },
      { id: "review", title: "初审", attempt: 1, status: "failed", nodeId: "checker" },
    ]);
  });

  it("falls back to the root name the task already reported before the team is read", () => {
    expect(
      taskComposerContext({
        taskId: "task-1",
        title: "新任务",
        steps: [],
        organization: undefined,
        rootName: "项目总监",
      }),
    ).toMatchObject({ rootRole: { name: "项目总监" }, roles: [] });
    expect(
      taskComposerContext({
        taskId: "task-1",
        title: "新任务",
        steps: [],
        organization: undefined,
      }).rootRole,
    ).toBeUndefined();
  });
});
