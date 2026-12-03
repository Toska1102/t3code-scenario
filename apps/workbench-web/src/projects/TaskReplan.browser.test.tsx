import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { rootGoalUploadBrowser } from "../../test/rootGoalUploadBrowser";
import { ProjectChatScope } from "./ProjectChat";
import { ProjectDetail } from "./ProjectDetail";
import { RootGoalTask } from "./RootGoalTask";
import { parseProductRoute } from "./productRoutes";

it("locks the new plan from the full plan dialog and switches to the new round", async () => {
  await page.viewport(1440, 900);
  // The controlled provider parks the leaf so the task stays replannable.
  await using fixture = await rootGoalUploadBrowser(false, false, true);
  window.history.replaceState({}, "", "/");
  let taskId: string;
  {
    await using screen = await render(
      <ProjectChatScope projectId={fixture.project.id}>
        <ProjectDetail
          projectId={fixture.project.id}
          refresh={0}
          mounts={{}}
          onOrganization={() => {}}
          onSettings={() => {}}
        />
      </ProjectChatScope>,
    );
    const tasks = screen.getByRole("region", { name: "项目任务", exact: true });
    await userEvent.click(tasks.getByRole("button", { name: "新建任务", exact: true }));
    await expect.poll(() => parseProductRoute(window.location.hash).page).toBe("goal-task");
    const route = parseProductRoute(window.location.hash);
    if (route.page !== "goal-task") throw new Error("New task did not open its draft.");
    taskId = route.taskId;
  }

  await using screen = await render(
    <ProjectChatScope projectId={fixture.project.id}>
      <RootGoalTask project={fixture.project} taskId={taskId} />
    </ProjectChatScope>,
  );
  const draft = screen.getByRole("region", { name: "任务草稿" });
  await userEvent.fill(draft.getByRole("textbox", { name: "目标", exact: true }), "核实预算");
  await userEvent.click(draft.getByRole("button", { name: "生成拆分预览" }));
  await expect
    .element(draft.getByRole("list", { name: "拆分预览" }).getByText("leaf", { exact: true }))
    .toBeVisible();
  await userEvent.click(draft.getByRole("button", { name: "查看完整计划" }));
  const firstPlan = screen.getByRole("dialog", { name: /完整计划/ });
  await userEvent.click(firstPlan.getByRole("button", { name: "确认并开始执行" }));

  // The controlled leaf parks waiting for input, so the current round is replannable.
  const composer = screen.getByRole("textbox", { name: /发给/ });
  await expect.element(composer).toBeVisible();
  await userEvent.click(composer);
  await userEvent.keyboard("=");
  const taskOption = screen.getByRole("option");
  await expect.element(taskOption).toBeVisible();
  await userEvent.click(taskOption);
  await expect.element(screen.getByText(/范围：当前任务/)).toBeVisible();
  await userEvent.fill(composer, "只做研究");
  await userEvent.click(screen.getByRole("button", { name: /发送/ }));

  // The replanned version opens as the same full-plan dialog, from the central state.
  const viewReplan = screen.getByRole("button", { name: "查看完整计划" });
  await expect.element(viewReplan).toBeVisible();
  await expect.element(screen.getByText("新版完整计划待确认", { exact: true })).toBeVisible();
  await userEvent.click(viewReplan);
  const replanDialog = screen.getByRole("dialog", { name: /完整计划/ });
  await expect.element(replanDialog.getByText(/计划版本/)).toBeVisible();
  await expect.element(replanDialog.getByText("改动步骤", { exact: true })).toBeVisible();
  await expect
    .element(replanDialog.getByText("Audit the leaf output", { exact: true }))
    .toBeVisible();
  const confirm = replanDialog.getByRole("button", { name: "结束旧轮并开始新版" });
  await expect.element(confirm).toBeVisible();
  await userEvent.click(confirm);

  // After the lock the old round cannot be restored and the new round takes over.
  await expect
    .element(screen.getByRole("button", { name: "取消重规划并恢复执行" }))
    .not.toBeInTheDocument();
  // The replan progress stays observable after taskReplan clears.
  await expect
    .element(screen.getByText(/新版步骤已派发|新版 Agent 正在执行|新版已启动/))
    .toBeVisible();
  const stages = await fixture
    .readAgentBytes()
    .then((deliveries) => deliveries.map(({ stage }) => stage));
  // One planning delivery for the first version and one for the replanned version,
  // then a leaf from each round: the new round really dispatched after the lock.
  expect(stages.filter((stage) => stage === "plan")).toHaveLength(2);
  expect(stages.filter((stage) => stage === "leaf")).toHaveLength(2);

  // The ended round is reachable read-only from the run-version selector.
  const selector = screen.getByRole("combobox", { name: "运行版本" });
  await expect.element(selector).toHaveClass("workbench-language-picker");
  const historyOption = screen.getByRole("option", { name: /历史执行轮/ });
  await expect.element(historyOption).toBeInTheDocument();
  await userEvent.selectOptions(selector, historyOption.element() as HTMLOptionElement);
  const historyRoute = parseProductRoute(window.location.hash);
  await screen.rerender(
    <ProjectChatScope projectId={fixture.project.id}>
      <RootGoalTask
        project={fixture.project}
        taskId={taskId}
        {...(historyRoute.page === "goal-task" && historyRoute.roundId
          ? { roundId: historyRoute.roundId }
          : {})}
      />
    </ProjectChatScope>,
  );
  await expect.element(screen.getByRole("button", { name: "返回当前执行轮" })).toBeVisible();
  await expect.element(screen.getByRole("textbox", { name: /发给/ })).not.toBeInTheDocument();
  const historyStep = screen.getByRole("button", { name: /^查看/ });
  await expect.element(historyStep).toBeVisible();
  await userEvent.click(historyStep);
  await expect.element(screen.getByRole("region", { name: /· 第 1 次尝试/ })).toBeVisible();
  // The ended round's activity is read with its own attempt, never the live attempt.
  await userEvent.click(screen.getByText("步骤活动", { exact: true }));
  await expect
    .poll(() =>
      fixture.requests.some(
        (url) =>
          /\/steps\/[^/]+\/activity\?/.test(url) &&
          /[?&]round=/.test(url) &&
          url.includes("historicalAttempt=1") &&
          !url.includes("expectedAttempt="),
      ),
    )
    .toBe(true);

  // Switching back re-enters the live round with its composer.
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "运行版本" }), "");
  await screen.rerender(
    <ProjectChatScope projectId={fixture.project.id}>
      <RootGoalTask project={fixture.project} taskId={taskId} />
    </ProjectChatScope>,
  );
  await expect.element(screen.getByRole("textbox", { name: /发给/ })).toBeVisible();
});
