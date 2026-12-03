import "../../workbench.css";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import { render } from "../../test-support/render";
import { buildDemoProject } from "./fixtures";
import { createDemoPorts, type DemoTestPorts } from "./demoAdapter";
import { TaskDetailPage, type TaskDetailPageProps } from "./TaskDetailPage";
import { TaskRailCollapseButton } from "./taskRail";

/**
 * The page is a controlled surface: the owner of the task rail decides which
 * task is selected. This harness plays that owner so tests can switch tasks
 * the way the real project page does.
 */
function TaskSelectionHarness(
  props: Omit<TaskDetailPageProps, "selectedTaskId" | "onSelectTask"> & { initialTaskId: string },
) {
  const [taskId, setTaskId] = useState(props.initialTaskId);
  return <TaskDetailPage {...props} selectedTaskId={taskId} onSelectTask={setTaskId} />;
}

async function setup(portsOverride?: (ports: DemoTestPorts) => void, harness: boolean = false) {
  await browserPage.viewport(1440, 900);
  const demo = buildDemoProject();
  const ports = createDemoPorts(demo);
  portsOverride?.(ports);
  const page = harness ? (
    <TaskSelectionHarness
      projectName={demo.projectName}
      team={demo.team}
      tasks={demo.tasks}
      initialTaskId="t25"
      ports={ports}
      onBackToProject={vi.fn()}
      onOpenAgentConnections={vi.fn()}
    />
  ) : (
    <TaskDetailPage
      projectName={demo.projectName}
      team={demo.team}
      tasks={demo.tasks}
      selectedTaskId="t25"
      onSelectTask={vi.fn()}
      ports={ports}
      onBackToProject={vi.fn()}
      onOpenAgentConnections={vi.fn()}
    />
  );
  const screen = await render(page);
  // Wait for the snapshot round-trip so tests observe a ready page.
  await expect.element(screen.getByText("已完成 · 4 / 4 步完成")).toBeInTheDocument();
  return {
    demo,
    ports,
    screen,
    async [Symbol.asyncDispose]() {
      await screen[Symbol.asyncDispose]();
    },
  };
}

function composerOf(screen: { container: HTMLElement }) {
  // The page renders exactly one composer textarea.
  return screen.container.querySelector("textarea") as HTMLTextAreaElement;
}

describe("TaskDetailPage (04.01)", () => {
  it("renders the design layout: top bar, team rail, task rail, graph, activity feed and conversation", async () => {
    await using setupResult = await setup();
    const { screen } = setupResult;
    await expect.element(screen.getByText("返回项目详情")).toBeInTheDocument();
    await expect.element(screen.getByText("Agent 连接")).toBeInTheDocument();
    // The team info rail is a definition list: every term still has a description.
    const terms = Array.from(screen.container.querySelectorAll(".task-sidebar dl dt"));
    expect(terms.length).toBeGreaterThan(0);
    for (const term of terms) {
      expect(term.nextElementSibling?.tagName).toBe("DD");
    }
    await expect.element(screen.getByTitle("t25", { exact: true }).first()).toBeInTheDocument();
    expect(screen.container.querySelector(".task-sidebar")?.textContent).not.toContain("#025");
    // Step graph nodes
    await expect
      .element(screen.getByRole("button", { name: "查看明确岗位审核标准" }))
      .toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "查看初审简历" })).toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "查看汇总待核事项" }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "查看复核审核建议" }))
      .toBeInTheDocument();
    // Activity feed
    await expect.element(screen.getByText("产品经理简历审核 运行活动")).toBeInTheDocument();
    await expect.element(screen.getByText("完成初审简历")).toBeInTheDocument();
    // Conversation section
    await expect.element(screen.getByText("会话")).toBeInTheDocument();
    await expect.element(screen.getByText("发送")).toBeInTheDocument();
  });

  it("filters the activity rail by step and restores the full feed", async () => {
    await using setupResult = await setup();
    const { screen } = setupResult;
    const filter = screen.getByRole("combobox", { name: "按步骤筛选活动" });
    await userEvent.selectOptions(filter, "step-review");
    expect(screen.container.textContent).toContain("完成初审简历");
    expect(screen.container.textContent).not.toContain("完成明确岗位审核标准");
    await userEvent.selectOptions(filter, "");
    expect(screen.container.textContent).toContain("完成明确岗位审核标准");
  });

  it("keeps failed and waiting review nodes distinguishable when selected by keyboard", async () => {
    const demo = buildDemoProject();
    const base = demo.snapshots.get("t25")!;
    await using screen = await render(
      <TaskDetailPage
        projectName={demo.projectName}
        team={demo.team}
        tasks={demo.tasks}
        selectedTaskId="t25"
        onSelectTask={() => {}}
        onBackToProject={() => {}}
        goalSnapshot={{
          ...base,
          status: "failed",
          graph: {
            edges: [],
            steps: [
              { id: "failed", title: "撰写报告", agentName: "Agent", status: "failed" },
              { id: "gate", title: "核实来源", agentName: "HR", status: "waiting-review" },
            ],
          },
        }}
      />,
    );
    const failed = screen.getByRole("button", { name: "查看撰写报告" });
    const gate = screen.getByRole("button", { name: "查看核实来源" });
    const failedNode = (await failed.element()) as HTMLButtonElement;
    const gateNode = (await gate.element()) as HTMLButtonElement;
    const failedColor = getComputedStyle(failedNode).borderColor;
    const gateColor = getComputedStyle(gateNode).borderColor;
    expect(failedColor).not.toBe(gateColor);
    failedNode.focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(failed).toHaveAttribute("aria-pressed", "true");
    expect(getComputedStyle(failedNode).borderColor).toBe(failedColor);
    await expect.element(failed).toHaveAccessibleDescription(/失败/);
    gateNode.focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(gate).toHaveAttribute("aria-pressed", "true");
    expect(getComputedStyle(gateNode).borderColor).toBe(gateColor);
    await expect.element(gate).toHaveAccessibleDescription(/待评审/);
  });

  it("selects the step an activity belongs to when the activity is clicked", async () => {
    await using setupResult = await setup();
    const { screen } = setupResult;
    const user = userEvent.setup();
    await user.click(screen.getByText("完成初审简历"));
    const stepNode = screen.container.querySelector('[data-step-id="step-review"]');
    expect(stepNode?.getAttribute("data-selected")).toBe("true");
  });

  it("shows why an unlinked activity cannot jump to a step", async () => {
    await using setupResult = await setup();
    const { screen } = setupResult;
    const unlinked = screen.container.querySelector('[data-activity-id="a5"]');
    expect(unlinked?.tagName).toBe("SPAN");
    expect(unlinked?.textContent).toContain("活动未关联步骤");
    // Linked activities stay clickable buttons.
    expect(screen.container.querySelector('[data-activity-id="a2"]')?.tagName).toBe("BUTTON");
  });

  it("keeps each task's graph, activities and conversations isolated when switching tasks", async () => {
    await using setupResult = await setup(undefined, true);
    const { screen } = setupResult;
    const user = userEvent.setup();
    await user.click(screen.getByTitle("t24", { exact: true }).first());
    await expect.element(screen.getByText("待评审 · 2 / 4 步完成")).toBeInTheDocument();
    // t24 has no 完成汇总待核事项 activity yet
    expect(screen.container.querySelector('[data-activity-id="a3"]')).toBeNull();
    // conversation switcher only offers t24's scopes
    const options = [
      ...screen.container.querySelectorAll('select[aria-label="切换会话"] option'),
    ].map((o) => o.textContent);
    expect(options).toEqual(["项目助手", "只读观察"]);
  });

  it("exposes failure and review status when selecting steps with the keyboard", async () => {
    await using setupResult = await setup((ports) => {
      const snapshot = ports.snapshots.get("t24")!;
      ports.snapshots.set("t24", {
        ...snapshot,
        graph: {
          ...snapshot.graph,
          steps: snapshot.graph.steps.map((step) => {
            if (step.id === "step-review-24") return { ...step, status: "failed" };
            if (step.id === "step-recheck-24") return { ...step, status: "waiting-review" };
            return step;
          }),
        },
      });
    }, true);
    const { screen } = setupResult;
    const user = userEvent.setup();
    await user.click(screen.getByTitle("t24", { exact: true }).first());
    const failed = screen.getByRole("button", { name: "查看初审简历", exact: true });
    const review = screen.getByRole("button", { name: "查看复核审核建议", exact: true });
    await expect.element(failed).toBeInTheDocument();
    await expect.element(review).toBeInTheDocument();
    await expect.element(failed).toHaveAccessibleDescription(/失败/);
    await expect.element(review).toHaveAccessibleDescription(/待评审/);
    (failed.element() as HTMLElement).focus();
    await user.keyboard("{Enter}");
    await expect.element(failed).toHaveAttribute("aria-pressed", "true");
    (review.element() as HTMLElement).focus();
    await user.keyboard("{Enter}");
    await expect.element(review).toHaveAttribute("aria-pressed", "true");
    await expect.element(failed).toHaveAttribute("aria-pressed", "false");
  });

  it("preserves per-conversation drafts across conversation and task switches", async () => {
    const demo = buildDemoProject();
    const ports = createDemoPorts(demo);
    await using screen = await render(
      <TaskDetailPage
        projectName={demo.projectName}
        team={demo.team}
        tasks={demo.tasks}
        selectedTaskId="t25"
        onSelectTask={vi.fn()}
        ports={ports}
        onBackToProject={vi.fn()}
        onOpenAgentConnections={vi.fn()}
      />,
    );
    await expect.element(screen.getByText("已完成 · 4 / 4 步完成")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.type(
      screen.getByPlaceholder("询问或补充 产品经理简历审核 的任务材料..."),
      "进度如何了",
    );
    await user.selectOptions(
      screen.getByRole("combobox", { name: "切换会话" }),
      "步骤线程 · 初审简历",
    );
    expect(screen.container.querySelector("textarea")).toBeNull();
    // back to the project assistant, draft restored
    await user.selectOptions(screen.getByRole("combobox", { name: "切换会话" }), "项目助手");
    expect(composerOf(screen).value).toBe("进度如何了");
  });

  it("sends a non-empty message, blocks empty sends and offers retry on failure", async () => {
    const demo = buildDemoProject();
    const ports = createDemoPorts(demo);
    const sendSpy = vi.spyOn(ports.conversations, "sendMessage");
    sendSpy.mockRejectedValueOnce(new Error("发送失败"));
    await using screen = await render(
      <TaskDetailPage
        projectName={demo.projectName}
        team={demo.team}
        tasks={demo.tasks}
        selectedTaskId="t25"
        onSelectTask={vi.fn()}
        ports={ports}
        onBackToProject={vi.fn()}
        onOpenAgentConnections={vi.fn()}
      />,
    );
    await expect.element(screen.getByText("已完成 · 4 / 4 步完成")).toBeInTheDocument();
    const user = userEvent.setup();
    const send = () => screen.getByText("发送").element() as unknown as HTMLButtonElement;
    expect(send().disabled).toBe(true);
    await user.type(
      screen.getByPlaceholder("询问或补充 产品经理简历审核 的任务材料..."),
      "进度如何了",
    );
    expect(send().disabled).toBe(false);
    await user.click(screen.getByText("发送"));
    await expect.element(screen.getByText("进度如何了")).toBeInTheDocument();
    expect(sendSpy).toHaveBeenCalledWith(
      { taskId: "t25", kind: "project-assistant", stepId: null },
      "进度如何了",
    );
    // failed send shows retry in place
    await expect.element(screen.getByText("重试")).toBeInTheDocument();
    sendSpy.mockResolvedValueOnce({ messageId: "m2" });
    await user.click(screen.getByText("重试"));
    expect(sendSpy).toHaveBeenLastCalledWith(
      { taskId: "t25", kind: "project-assistant", stepId: null },
      "进度如何了",
    );
  });

  it("routes a late reply to its own conversation, not the one being viewed", async () => {
    await using setupResult = await setup(undefined, true);
    const { ports, screen } = setupResult;
    const user = userEvent.setup();
    ports.appendMessage(
      { taskId: "t24", kind: "project-assistant", stepId: null },
      {
        id: "late-1",
        role: "assistant",
        text: "t24 的迟到回复",
        status: "sent",
      },
    );
    // not visible in t25's current conversation
    expect(screen.container.textContent).not.toContain("t24 的迟到回复");
    await user.click(screen.getByTitle("t24", { exact: true }).first());
    await expect.element(screen.getByText("待评审 · 2 / 4 步完成")).toBeInTheDocument();
    await expect.element(screen.getByText("t24 的迟到回复")).toBeInTheDocument();
  });

  it("refetches the snapshot after a stream gap", async () => {
    await using setupResult = await setup();
    const { ports, screen } = setupResult;
    const fetchSpy = vi.spyOn(ports.snapshot, "fetchSnapshot");
    const activity = {
      id: "gap-1",
      kind: "step" as const,
      title: "断档期间完成的活动",
      time: "16:30",
      actor: "招聘 / Codex",
      stepId: "step-review",
    };
    ports.snapshots.set("t25", {
      ...ports.snapshots.get("t25")!,
      activities: [...ports.snapshots.get("t25")!.activities, activity],
    });
    ports.emitGap("t25");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await expect.element(screen.getByText("断档期间完成的活动")).toBeInTheDocument();
  });

  it("degrades gracefully when AgentTrail is unavailable and retries on demand", async () => {
    await using setupResult = await setup();
    const { ports, screen } = setupResult;
    const fetchSpy = vi.spyOn(ports.snapshot, "fetchSnapshot");
    ports.emitEvent("t25", { type: "agent-trail-unavailable", reason: "AgentTrail 扩展未连接" });
    await expect.element(screen.getByText("AgentTrail 扩展未连接")).toBeInTheDocument();
    // task graph and conversation stay visible
    await expect.element(screen.getByRole("button", { name: "查看初审简历" })).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByText("重试 AgentTrail"));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await expect.element(screen.getByText("AgentTrail 扩展未连接")).not.toBeInTheDocument();
  });

  it("shows a transport failure with retry and recovers when the fetch succeeds", async () => {
    const demo = buildDemoProject();
    const ports = createDemoPorts(demo);
    ports.failNextSnapshot("连接中断");
    await using screen = await render(
      <TaskDetailPage
        projectName={demo.projectName}
        team={demo.team}
        tasks={demo.tasks}
        selectedTaskId="t25"
        onSelectTask={vi.fn()}
        ports={ports}
        onBackToProject={vi.fn()}
        onOpenAgentConnections={vi.fn()}
      />,
    );
    await expect.element(screen.getByText("暂时无法加载任务：连接中断")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByText("重试"));
    await expect.element(screen.getByText("已完成 · 4 / 4 步完成")).toBeInTheDocument();
    await expect.element(screen.getByText("暂时无法加载任务：连接中断")).not.toBeInTheDocument();
  });

  it("renders provided review and results slots", async () => {
    const demo = buildDemoProject();
    const ports = createDemoPorts(demo);
    await using screen = await render(
      <TaskDetailPage
        projectName={demo.projectName}
        team={demo.team}
        tasks={demo.tasks}
        selectedTaskId="t25"
        onSelectTask={vi.fn()}
        ports={ports}
        onBackToProject={vi.fn()}
        onOpenAgentConnections={vi.fn()}
        reviewSlot={<div>评审槽位内容</div>}
        resultsSlot={<div>结果槽位内容</div>}
      />,
    );
    await expect.element(screen.getByText("评审槽位内容")).toBeInTheDocument();
    await expect.element(screen.getByText("结果槽位内容")).toBeInTheDocument();
  });

  it("keeps current and historical evidence scoped to the selected step and attempt", async () => {
    await using setupResult = await setup((ports) => {
      const snapshot = ports.snapshots.get("t25")!;
      const stepId = "step-recheck";
      const prior = {
        ...snapshot.activities.find((activity) => activity.stepId === stepId)!,
        attempt: 1,
      };
      const activity = {
        id: "attempt-3",
        kind: "agenttrail" as const,
        title: "读取更新后的审核材料",
        time: "2026-06-30T12:34:56Z",
        actor: "HR 总管",
        stepId,
        attempt: 3,
      };
      const withEvidence = {
        ...snapshot,
        graph: {
          ...snapshot.graph,
          steps: snapshot.graph.steps.map((step) =>
            step.id === stepId ? { ...step, attempt: 3 } : step,
          ),
        },
        activities: [
          ...snapshot.activities,
          { ...prior, id: "attempt-1" },
          {
            id: "untagged",
            title: "未标记尝试的活动",
            kind: activity.kind,
            time: activity.time,
            actor: activity.actor,
            stepId,
          },
        ],
        attemptEvidence: [
          {
            stepId,
            attempt: 3,
            currentAction: "核实新材料",
            waitReason: "approval" as const,
            lastActivityAt: activity.time,
            agentTrail: { available: true },
            activities: [activity],
          },
        ],
      };
      ports.snapshots.set("t25", withEvidence);
    });
    const { screen } = setupResult;
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "查看复核审核建议" }));
    const current = screen.getByRole("region", { name: "当前尝试" });
    await expect.element(current.getByText("核实新材料")).toBeVisible();
    await expect.element(current.getByText("批准", { exact: true })).toBeVisible();
    await expect.element(current.getByText("AgentTrail 已关联此尝试。")).toBeVisible();
    expect(current.element().querySelector("time")?.dateTime).toBe("2026-06-30T12:34:56Z");
    await expect.element(screen.getByText(/AgentTrail · 2026-06-30/)).toBeVisible();
    await expect.element(screen.getByText("复核通过")).not.toBeVisible();
    await expect.element(screen.getByText("未标记尝试的活动")).not.toBeInTheDocument();
    await expect.element(screen.getByText("部分历史尝试的证据不可用。")).toBeVisible();
    await user.click(screen.getByText("第 1 次尝试", { exact: true }));
    await expect.element(screen.getByText("复核通过")).toBeVisible();
    await expect.element(screen.getByText(/T3 · 16:24/)).toBeVisible();
    await user.click(screen.getByText("查看全部活动"));
    await expect.element(screen.getByText("完成明确岗位审核标准")).toBeVisible();
    await expect.element(screen.getByText("未标记尝试的活动")).toBeVisible();
  });

  it("does not reuse task-level availability or an earlier attempt's connection", async () => {
    await using setupResult = await setup((ports) => {
      const snapshot = ports.snapshots.get("t24")!;
      const stepId = "step-recheck-24";
      ports.snapshots.set("t24", {
        ...snapshot,
        agentTrail: { available: false, reason: "任务级连接状态" },
        stepAgentTrail: {
          [stepId]: { attempt: 1, status: { available: false, reason: "过期连接状态" } },
        },
        graph: {
          ...snapshot.graph,
          steps: snapshot.graph.steps.map((step) =>
            step.id === stepId ? { ...step, attempt: 2 } : step,
          ),
        },
      });
    }, true);
    const { screen } = setupResult;
    const user = userEvent.setup();
    await user.click(screen.getByTitle("t24", { exact: true }).first());
    await expect.element(screen.getByText("任务级连接状态")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "查看复核审核建议" }));
    await expect.element(screen.getByText("此尝试的 AgentTrail 状态未知。")).toBeVisible();
    await expect.element(screen.getByText("历史尝试的证据不可用。")).toBeVisible();
    await expect.element(screen.getByText("任务级连接状态")).not.toBeInTheDocument();
    await expect.element(screen.getByText("过期连接状态")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "查看初审简历" })).toBeVisible();
  });

  it("jumps from a selected step to its step conversation", async () => {
    await using setupResult = await setup();
    const { screen } = setupResult;
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "查看初审简历" }));
    await user.click(screen.getByText("查看步骤记录"));
    await expect
      .element(screen.getByText("只读记录。如需补充信息，请切换到根节点会话。"))
      .toBeInTheDocument();
    expect(screen.container.querySelector("textarea")).toBeNull();
    expect(
      Array.from(screen.container.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "发送",
      ),
    ).toBe(false);
    const combobox = screen.getByRole("combobox", { name: "切换会话" });
    expect((combobox.element() as unknown as HTMLSelectElement).value).toBe(
      "t25::step-thread::step-review",
    );
  });

  it("preserves each task's selected step when switching tasks and back", async () => {
    await using setupResult = await setup(undefined, true);
    const { screen } = setupResult;
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "查看初审简历" }));
    let node = screen.container.querySelector('[data-step-id="step-review"]');
    expect(node?.getAttribute("data-selected")).toBe("true");
    await user.click(screen.getByTitle("t24", { exact: true }).first());
    await expect.element(screen.getByText("待评审 · 2 / 4 步完成")).toBeInTheDocument();
    node = screen.container.querySelector('[data-step-id="step-review-24"]');
    expect(node?.getAttribute("data-selected")).toBe("false");
    await user.click(screen.getByTitle("t25", { exact: true }).first());
    await expect.element(screen.getByText("已完成 · 4 / 4 步完成")).toBeInTheDocument();
    node = screen.container.querySelector('[data-step-id="step-review"]');
    expect(node?.getAttribute("data-selected")).toBe("true");
  });

  it("collapses each side rail from its own section title and reopens from the same side", async () => {
    await browserPage.viewport(1440, 900);
    const demo = buildDemoProject();
    const ports = createDemoPorts(demo);
    const page = (props: Partial<TaskDetailPageProps> = {}) => (
      <TaskDetailPage
        projectName={demo.projectName}
        team={demo.team}
        tasks={demo.tasks}
        selectedTaskId="t25"
        onSelectTask={vi.fn()}
        ports={ports}
        onBackToProject={vi.fn()}
        renderGoalStepDetails={(step) => <p>{step.title}</p>}
        projectChat={
          <div className="goal-thread">
            <div className="goal-thread-header">
              <TaskRailCollapseButton />
              <h2>项目群聊</h2>
            </div>
            <textarea aria-label="发给root" defaultValue="" />
          </div>
        }
        {...props}
      />
    );
    await using screen = await render(page());
    await expect.element(screen.getByText("已完成 · 4 / 4 步完成")).toBeInTheDocument();
    const main = () => screen.container.querySelector(".task-main")!.getBoundingClientRect();
    const expanded = main().width;
    // The old horizontal collapse bar is gone; each control lives in its own rail title.
    expect(screen.container.querySelector(".task-side-controls")).toBeNull();
    expect(
      Array.from(screen.container.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "组织架构",
      ),
    ).toBe(false);
    expect(
      Array.from(screen.container.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "项目设置",
      ),
    ).toBe(false);
    const user = userEvent.setup();
    // Both collapse controls are the same bordered pill, not the old text link.
    const leftToggle = screen.getByRole("button", { name: "收起左栏" }).element();
    const leftStyle = getComputedStyle(leftToggle);
    expect(leftStyle.borderTopWidth).toBe("1px");
    expect(parseFloat(leftStyle.paddingInlineStart)).toBeGreaterThan(0);
    // aria-controls names the element that actually hides, the rail body.
    expect(leftToggle.getAttribute("aria-controls")).toBe(
      screen.container.querySelector(".task-sidebar-body")!.id,
    );
    // Right-rail collapse sits beside the 项目群聊 title, matching the left rail.
    const collapseRight = screen.getByRole("button", { name: "收起右栏" });
    expect(
      screen.container.querySelector(".goal-thread-header")?.contains(collapseRight.element()),
    ).toBe(true);
    expect(collapseRight.element().textContent).toContain("收起右栏");
    await user.type(screen.getByRole("textbox", { name: "发给root" }), "未发送的输入");
    const composer = screen.getByRole("textbox", { name: "发给root" }).element();
    await user.click(screen.getByRole("button", { name: "收起左栏" }));
    await expect.element(screen.getByRole("heading", { name: "团队管理" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "展开左栏" })).toBeVisible();
    // Focus follows the control the collapse replaced, so the way back is keyboard reachable.
    expect(document.activeElement?.getAttribute("aria-label")).toBe("展开左栏");
    expect(main().width).toBeGreaterThan(expanded);
    await user.click(screen.getByRole("button", { name: "展开左栏" }));
    await expect.element(screen.getByRole("heading", { name: "团队管理" })).toBeVisible();
    expect(document.activeElement?.textContent).toBe("团队管理");
    expect(main().width).toBeCloseTo(expanded, 0);
    await user.click(screen.getByRole("button", { name: "收起右栏" }));
    await expect.element(screen.getByRole("heading", { name: "项目群聊" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "展开右栏" })).toBeVisible();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("展开右栏");
    expect(main().width).toBeGreaterThan(expanded);
    await user.click(screen.getByRole("button", { name: "展开右栏" }));
    await expect.element(screen.getByRole("heading", { name: "项目群聊" })).toBeVisible();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("项目群聊");
    expect(main().width).toBeCloseTo(expanded, 0);
    // Collapse hides the rail instead of unmounting it, so unsent input survives
    // the round trip as the same field (S04).
    const restored = screen.getByRole("textbox", { name: "发给root" }).element();
    expect(restored).toBe(composer);
    expect((restored as HTMLTextAreaElement).value).toBe("未发送的输入");
  });

  it("keeps both rail toggles reachable on a narrow screen", async () => {
    await browserPage.viewport(390, 844);
    try {
      const demo = buildDemoProject();
      const ports = createDemoPorts(demo);
      await using screen = await render(
        <TaskDetailPage
          projectName={demo.projectName}
          team={demo.team}
          tasks={demo.tasks}
          selectedTaskId="t25"
          onSelectTask={vi.fn()}
          ports={ports}
          onBackToProject={vi.fn()}
          renderGoalStepDetails={(step) => <p>{step.title}</p>}
          projectChat={
            <div className="goal-thread">
              <div className="goal-thread-header">
                <TaskRailCollapseButton />
                <h2>项目群聊</h2>
              </div>
              <textarea aria-label="发给root" defaultValue="" />
            </div>
          }
        />,
      );
      await expect.element(screen.getByText("已完成 · 4 / 4 步完成")).toBeInTheDocument();
      const user = userEvent.setup();
      const width = (selector: string) =>
        screen.container.querySelector(selector)!.getBoundingClientRect().width;
      // Both rails start collapsed as overlays, so the glyph strips are the way in,
      // and a collapsed rail stays a narrow strip in the narrow layout too.
      await expect.element(screen.getByRole("button", { name: "展开左栏" })).toBeVisible();
      // 40px plus the rail's 1px border.
      expect(width(".task-sidebar")).toBeLessThanOrEqual(41);
      expect(width(".task-sidebar")).toBeGreaterThanOrEqual(40);
      expect(width(".task-followup")).toBeLessThanOrEqual(41);
      expect(width(".task-followup")).toBeGreaterThanOrEqual(40);
      // The collapsed strips are overlays, so the centre keeps clear of them
      // instead of having its controls and labels clipped under the edge.
      const edge = (selector: string) =>
        screen.container.querySelector(selector)!.getBoundingClientRect();
      expect(edge(".task-toolbar").left).toBeGreaterThanOrEqual(edge(".task-sidebar").right);
      expect(edge(".task-main").right - edge(".task-followup").left).toBeGreaterThanOrEqual(0);
      expect(edge(".task-run-view").right).toBeLessThanOrEqual(edge(".task-followup").left);
      await user.click(screen.getByRole("button", { name: "展开左栏" }));
      await expect.element(screen.getByRole("heading", { name: "团队管理" })).toBeVisible();
      expect(width(".task-sidebar")).toBeGreaterThan(200);
      // Open the right overlay too, so closing the left one collapses both. The
      // overlays cover each other at this width, so reach the left control by keyboard.
      await user.click(screen.getByRole("button", { name: "展开右栏" }));
      await expect.element(screen.getByRole("heading", { name: "项目群聊" })).toBeVisible();
      screen.getByRole("button", { name: "收起左栏" }).element().focus();
      await user.keyboard("{Enter}");
      await expect.element(screen.getByRole("button", { name: "展开左栏" })).toBeVisible();
      // Collapsing the left rail also closes the right overlay here, but focus
      // stays with the rail the user actually closed.
      expect(document.activeElement?.getAttribute("aria-label")).toBe("展开左栏");
      expect(width(".task-sidebar")).toBeLessThanOrEqual(41);
      await user.click(screen.getByRole("button", { name: "展开右栏" }));
      await expect.element(screen.getByRole("heading", { name: "项目群聊" })).toBeVisible();
      expect(width(".task-followup")).toBeGreaterThan(200);
      await user.click(screen.getByRole("button", { name: "收起右栏" }));
      await expect.element(screen.getByRole("button", { name: "展开右栏" })).toBeVisible();
      expect(width(".task-followup")).toBeLessThanOrEqual(41);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    } finally {
      await browserPage.viewport(1440, 900);
    }
  });
});
