import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { rootGoalUploadBrowser } from "../../test/rootGoalUploadBrowser";
import { RootGoalComposer } from "./RootGoalComposer";
import { RootGoalTask } from "./RootGoalTask";
import { ProjectChatScope } from "./ProjectChat";
import type { Project } from "./productClient";
import { parseProductRoute } from "./productRoutes";
import { rootGoalClient } from "./rootGoalClient";

async function mountHarness(reviewMeter = false) {
  await page.viewport(1440, 900);
  return rootGoalUploadBrowser(reviewMeter);
}

function renderTask(project: Project, taskId: string) {
  return render(
    <ProjectChatScope projectId={project.id}>
      <RootGoalTask project={project} taskId={taskId} />
    </ProjectChatScope>,
  );
}

async function downloadAttachments(container: HTMLElement) {
  const downloads: Promise<{ name: string; text: string }>[] = [];
  using click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    const name = this.download;
    downloads.push(
      fetch(this.href).then(async (response) => ({ name, text: await response.text() })),
    );
  });
  const buttons = container.querySelectorAll<HTMLButtonElement>(
    'ul[aria-label="已提交附件"] button',
  );
  for (const [index, button] of [...buttons].entries()) {
    button.click();
    await expect.poll(() => click.mock.calls.length).toBe(index + 1);
  }
  return Promise.all(downloads);
}

it("shows a direct answer in the task conversation without a formal deliverable", async () => {
  await using fixture = await mountHarness();
  await using screen = await render(<RootGoalComposer project={fixture.project} />);
  await userEvent.fill(screen.getByRole("textbox", { name: "目标", exact: true }), "计算19+23");
  await userEvent.click(screen.getByRole("button", { name: "提交目标" }));
  await expect.element(screen.getByRole("link", { name: "最近提交的目标任务" })).toBeVisible();
  const route = parseProductRoute(window.location.hash);
  if (route.page !== "goal-task") throw new Error("Goal submission did not navigate to its task.");
  await using task = await renderTask(fixture.project, route.taskId);
  await expect.element(task.getByText("42", { exact: true })).toBeVisible();
  await expect.element(task.getByText("工作台", { exact: true })).toBeVisible();
  await expect.element(task.getByRole("link", { name: "预览结果" })).not.toBeInTheDocument();
});

it("delivers browser-selected file bytes through real goal HTTP, file storage and agent threads", async () => {
  await using fixture = await mountHarness();
  sessionStorage.clear();
  const originalBytes = "预算：100000\n原始证据，不能只传文件名。\n";
  const clarificationBytes = "补充：预算包含税费。\n";
  let taskId: string;
  {
    await using screen = await render(<RootGoalComposer project={fixture.project} />);
    await userEvent.fill(screen.getByRole("textbox", { name: "目标", exact: true }), "核实预算");
    await userEvent.upload(
      screen.getByLabelText("目标附件"),
      new File([originalBytes], "预算.txt", { type: "text/plain" }),
    );
    await expect.element(screen.getByText("已附上", { exact: true })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "提交目标" }));
    await expect.element(screen.getByRole("link", { name: "最近提交的目标任务" })).toBeVisible();
    const route = parseProductRoute(window.location.hash);
    expect(route.page).toBe("goal-task");
    if (route.page !== "goal-task")
      throw new Error("Goal submission did not navigate to its task.");
    taskId = route.taskId;
  }
  const initialDeliveries = await fixture.readAgentBytes();
  expect(initialDeliveries.map((delivery) => delivery.stage)).toEqual(
    expect.arrayContaining(["plan", "leaf", "synthesis"]),
  );
  for (const delivery of initialDeliveries) {
    expect(delivery.threadId).not.toBe("");
    expect(delivery.bytes).toEqual([originalBytes]);
  }
  {
    await using screen = await renderTask(fixture.project, taskId);
    await expect.element(screen.getByRole("textbox", { name: "发给root" })).toBeVisible();
    await userEvent.click(screen.getByText("任务会话记录", { exact: true }));
    await expect.element(screen.getByRole("list", { name: "已提交附件" })).toBeVisible();
    expect(await downloadAttachments(screen.container)).toEqual([
      { name: "预算.txt", text: originalBytes },
    ]);
    const composer = screen.getByRole("textbox", { name: "发给root" });
    const card = await screen.getByRole("region", { name: "项目群聊" }).element();
    const main = await screen.getByRole("main").element();
    expect(card.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      main.getBoundingClientRect().right - 1,
    );
    const conversation = screen.getByRole("button", { name: /[收展].*右栏/ });
    // The right-rail collapse control lives in the real 项目群聊 title row, with a label.
    const chatHeader = screen.container.querySelector(".goal-thread-header")!;
    expect(chatHeader.contains(conversation.element())).toBe(true);
    expect(conversation.element().textContent).toContain("收起右栏");
    // The control names the element it actually hides and announces its state.
    await expect.element(conversation).toHaveAttribute("aria-expanded", "true");
    const body = screen.container.querySelector(".task-followup-body")!;
    expect(conversation.element().getAttribute("aria-controls")).toBe(body.id);
    expect(body.id).not.toBe("");
    const title = screen.getByRole("heading", { name: "项目群聊", exact: true }).element();
    expect(
      conversation.element().compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const navigation = screen.getByRole("button", { name: "收起左栏" });
    await userEvent.click(navigation);
    await expect.element(screen.getByRole("heading", { name: "团队管理" })).not.toBeInTheDocument();
    await userEvent.fill(composer, "补充预算说明");
    await userEvent.click(conversation);
    await expect.element(composer).not.toBeInTheDocument();
    await userEvent.click(conversation);
    await expect.element(composer).toHaveValue("补充预算说明");
    await userEvent.fill(screen.getByRole("textbox", { name: "发给root" }), "补充预算说明");
    await userEvent.upload(
      screen.getByLabelText("补充材料（可选）"),
      new File([clarificationBytes], "补充.txt", { type: "text/plain" }),
    );
    await expect.element(screen.getByText("已附上", { exact: true })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "发送给root" }));
    await expect.element(screen.getByRole("textbox", { name: "发给root" })).toHaveValue("");
    const deliveries = await fixture.readAgentBytes();
    const followups = deliveries.slice(initialDeliveries.length);
    expect(followups.length).toBeGreaterThan(0);
    for (const delivery of followups) {
      expect(delivery.bytes).toEqual(expect.arrayContaining([originalBytes, clarificationBytes]));
    }
  }
  {
    await using screen = await renderTask(fixture.project, taskId);
    await expect.element(screen.getByRole("textbox", { name: "发给root" })).toBeVisible();
    await userEvent.click(screen.getByText("任务会话记录", { exact: true }));
    await expect.element(screen.getByRole("list", { name: "已提交附件" }).nth(1)).toBeVisible();
    expect(await downloadAttachments(screen.container)).toEqual([
      { name: "预算.txt", text: originalBytes },
      { name: "补充.txt", text: clarificationBytes },
    ]);
  }
  window.history.replaceState({}, "", "/");
  sessionStorage.clear();
});

it("opens the counterevidence paragraph from the current step attempt", async () => {
  await using fixture = await mountHarness();
  const taskId = await rootGoalClient.create(
    fixture.project.id,
    {
      goal: "Verify the meter reading",
      requestId: "browser-paragraph-evidence",
    },
    new AbortController().signal,
  );
  await using screen = await renderTask(fixture.project, taskId);
  await expect.element(screen.getByRole("link", { name: "预览结果" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "查看research" }));
  await userEvent.click(screen.getByRole("button", { name: /反证.*meter/ }));
  const citations = screen.getByRole("region", { name: "证据引用" });
  await expect
    .element(citations.getByText("The meter was overdue for calibration.", { exact: true }))
    .toBeVisible();
  await expect.element(citations.getByText(/leaf · 第 1 次尝试 · meter/)).toBeVisible();
});

it("opens counterevidence and identifies a partial excerpt in formal review", async () => {
  await using fixture = await mountHarness(true);
  const taskId = await rootGoalClient.create(
    fixture.project.id,
    {
      goal: "Verify the meter reading for formal review",
      requestId: "browser-review-evidence",
    },
    new AbortController().signal,
  );
  await using screen = await renderTask(fixture.project, taskId);
  const review = screen.getByRole("region", { name: "待审产出" });
  await expect.element(review.getByText("leaf · #1", { exact: true })).toBeVisible();
  const citations = review.getByRole("region", { name: "证据引用" });
  await expect.element(citations.getByRole("button", { name: /支持证据.*reading/ })).toBeVisible();
  await userEvent.click(citations.getByRole("button", { name: /反证.*meter/ }));
  await expect
    .element(citations.getByText("The meter was overdue for calibration.", { exact: true }))
    .toBeVisible();
  await expect.element(citations.getByText(/leaf · 第 1 次尝试 · meter/)).toBeVisible();
  await expect.element(citations.getByText("此摘录省略了部分引用原文。")).toBeVisible();
});
