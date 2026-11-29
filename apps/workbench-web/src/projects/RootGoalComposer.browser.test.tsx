import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { rootGoalUploadBrowser } from "../../test/rootGoalUploadBrowser";
import { RootGoalComposer } from "./RootGoalComposer";
import { RootGoalTask } from "./RootGoalTask";
import { parseProductRoute } from "./productRoutes";

let fixture: Awaited<ReturnType<typeof rootGoalUploadBrowser>>;

beforeAll(async () => {
  fixture = await rootGoalUploadBrowser();
});

afterAll(async () => {
  await fixture?.[Symbol.asyncDispose]();
});

it("delivers browser-selected file bytes through real goal HTTP, file storage and agent threads", async () => {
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
    await userEvent.click(screen.getByRole("button", { name: "交给根节点" }));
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
    await using screen = await render(<RootGoalTask project={fixture.project} taskId={taskId} />);
    await expect.element(screen.getByRole("textbox", { name: "发给根节点" })).toBeVisible();
    const originalLinks = screen.container.querySelectorAll<HTMLAnchorElement>("a[download]");
    expect(originalLinks).toHaveLength(1);
    expect(originalLinks[0]!.pathname).toContain(`/tasks/${taskId}/materials/`);
    expect(await (await fetch(originalLinks[0]!.href)).text()).toBe(originalBytes);
    await userEvent.fill(screen.getByRole("textbox", { name: "发给根节点" }), "补充预算说明");
    await userEvent.upload(
      screen.getByLabelText("目标附件"),
      new File([clarificationBytes], "补充.txt", { type: "text/plain" }),
    );
    await expect.element(screen.getByText("已附上", { exact: true })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "发送给根节点" }));
    await expect.element(screen.getByRole("textbox", { name: "发给根节点" })).toHaveValue("");
    const deliveries = await fixture.readAgentBytes();
    const followups = deliveries.slice(initialDeliveries.length);
    expect(followups.length).toBeGreaterThan(0);
    for (const delivery of followups) {
      expect(delivery.bytes).toEqual(expect.arrayContaining([originalBytes, clarificationBytes]));
    }
  }
  {
    await using screen = await render(<RootGoalTask project={fixture.project} taskId={taskId} />);
    await expect.element(screen.getByRole("textbox", { name: "发给根节点" })).toBeVisible();
    const links = [...screen.container.querySelectorAll<HTMLAnchorElement>("a[download]")];
    expect(links).toHaveLength(2);
    const downloads = await Promise.all(links.map(async (link) => (await fetch(link.href)).text()));
    expect(downloads).toEqual([originalBytes, clarificationBytes]);
  }
  window.history.replaceState({}, "", "/");
  sessionStorage.clear();
});
