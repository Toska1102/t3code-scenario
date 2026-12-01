import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";
import * as NodeFS from "node:fs";
import * as NodeEvents from "node:events";
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodeTimersPromises from "node:timers/promises";

const require = NodeModule.createRequire(import.meta.url);
const { chromium } = require(process.env.WORKBENCH_PLAYWRIGHT ?? "playwright");
const origin = process.env.WORKBENCH_TEST_ORIGIN;
const credential = process.env.WORKBENCH_TEST_CREDENTIAL;
NodeAssert.ok(origin && credential);
const agentTrail = process.env.WORKBENCH_TEST_AGENTTRAIL
  ? JSON.parse(process.env.WORKBENCH_TEST_AGENTTRAIL)
  : null;
const story46 = process.env.WORKBENCH_TEST_STORY_46
  ? JSON.parse(process.env.WORKBENCH_TEST_STORY_46)
  : null;
const clarify = !agentTrail && process.env.WORKBENCH_TEST_CLARIFICATION === "1";
const executionClarification =
  !agentTrail && process.env.WORKBENCH_TEST_EXECUTION_CLARIFICATION === "1";
const failDelivery = !agentTrail && process.env.WORKBENCH_TEST_DELIVERY_RECOVERY === "1";
const recoveryPath = agentTrail ? undefined : process.env.WORKBENCH_TEST_RECOVERY_DB;
NodeAssert.ok(!failDelivery || recoveryPath, "Delivery recovery requires --branch-recovery");
let recoveryDatabase;
let browser;
async function selectModel(api, base) {
  const provider = agentTrail ? "pi" : process.env.WORKBENCH_TEST_PROVIDER;
  if (agentTrail) {
    const { saveAgentTrailPi } = await import("./agenttrail-browser.mjs");
    await saveAgentTrailPi(api, base, agentTrail);
  }
  let selected;
  for (let i = 0; i < 60 && !selected; i++) {
    const catalog = await api.get(`${base}/agents`);
    NodeAssert.equal(catalog.status(), 200);
    const { instances } = await catalog.json();
    const requested = instances.find((instance) => instance.provider === provider);
    if (
      requested &&
      i % 10 === 1 &&
      (!requested.available || !requested.models.some((entry) => entry.verified))
    ) {
      const url = `${base}/agents/${encodeURIComponent(requested.instanceId)}`;
      if (!requested.enabled)
        NodeAssert.equal(
          (await api.post(`${url}/enabled`, { data: { enabled: true } })).status(),
          200,
        );
      NodeAssert.equal((await api.post(`${url}/check`, { data: {} })).status(), 200);
    }
    selected = instances.find(
      (instance) =>
        instance.available &&
        (!provider || instance.provider === provider) &&
        instance.models.some((model) => model.verified),
    );
    if (!selected) await NodeTimersPromises.setTimeout(1000);
  }
  NodeAssert.ok(selected, `No verified model for ${provider ?? "any local provider"}`);
  const models = selected.models.filter((entry) => entry.verified);
  const model =
    models.find((entry) => entry.enabled && /haiku|mini|flash/i.test(entry.id)) ??
    models.find((entry) => entry.enabled) ??
    models.find((entry) => /haiku|mini|flash/i.test(entry.id)) ??
    models[0];
  if (!model.enabled) {
    const url = `${base}/agents/${encodeURIComponent(selected.instanceId)}/models/${encodeURIComponent(model.id)}`;
    NodeAssert.equal((await api.patch(url, { data: { enabled: true } })).status(), 200);
  }
  return { selected, model };
}

async function run() {
  browser = await chromium.launch();
  const page = await browser.newPage();
  const api = page.request;
  NodeAssert.equal(
    (await api.post(`${origin}/api/auth/browser-session`, { data: { credential } })).status(),
    200,
  );
  const base = `${origin}/api/workbench`;
  const teamReply = await api.post(`${base}/teams`, {
    data: { requestId: NodeCrypto.randomUUID(), name: "目标验收团队" },
  });
  NodeAssert.equal(teamReply.status(), 201);
  const team = await teamReply.json();
  const projectReply = await api.post(`${base}/projects`, {
    data: {
      requestId: NodeCrypto.randomUUID(),
      teamId: team.id,
      name: "目标验收项目",
      workDirectory: process.env.WORKBENCH_TEST_MANUAL_WORKSPACE ?? null,
    },
  });
  NodeAssert.equal(projectReply.status(), 201);
  const project = await projectReply.json();
  NodeAssert.equal(
    (await (await api.get(`${base}/workflow-runtime`)).json()).workflowsEnabled,
    false,
  );
  await page.goto(`${origin}/#/projects/${project.id}`);
  await page.getByRole("combobox", { name: "Language", exact: true }).selectOption("zh");
  await page.getByRole("button", { name: "启用工作流执行" }).click();
  await page.getByRole("region", { name: "工作流执行设置" }).waitFor({ state: "detached" });
  NodeAssert.equal(
    (await (await api.get(`${base}/workflow-runtime`)).json()).workflowsEnabled,
    true,
  );
  console.log("PASS fresh installation enabled durable workflows from project UI");
  const { selected, model } = story46
    ? await (await import("./custom-model-browser.mjs")).verifyCustomModel(page, base, story46)
    : await selectModel(api, base);
  const orgUrl = `${base}/teams/${team.id}/organization`;
  const organizationReply = await api.get(orgUrl);
  NodeAssert.equal(
    organizationReply.status(),
    200,
    "Load the authenticated team's current organization before editing it",
  );
  const stored = await organizationReply.json();
  const attachmentCode =
    !agentTrail && process.env.WORKBENCH_TEST_IMAGE === "1"
      ? String(NodeCrypto.randomInt(10_000_000, 100_000_000))
      : null;
  const marker = agentTrail
    ? null
    : { recruiting: NodeCrypto.randomUUID(), payroll: NodeCrypto.randomUUID() };
  const reviewGoal = !agentTrail && process.env.WORKBENCH_TEST_GOAL_REVIEW === "1";
  const delegation = reviewGoal
    ? "Recruiting recommends hiring channels first. Payroll must estimate the budget for those specific channels, so its step must depend on the recruiting step."
    : "Delegate one independent step to recruiting and one to payroll.";
  const executionInstructions = executionClarification
    ? "Plan both independent branches immediately with needsInput=false; the goal is sufficient for planning. The payroll role discovers its missing approval identifier during execution, so do not ask for it before dispatch or invent it in step input. When payroll asks, relay its question to the user. Route the user's approval identifier only to that waiting step using answers with stepId and input, not a new plan. "
    : "";
  const nodes = ["root", "recruiting", "payroll"].map((id) => ({
    id,
    name: id,
    type: "role",
    responsibility: id,
    parentIds: id === "root" ? [] : ["root"],
    assignee: { kind: "agent", instanceId: selected.instanceId },
    reviewRules: [],
    tools: null,
    models: [model.id],
    tokenLimit: null,
    prompt: agentTrail
      ? ""
      : id === "root"
        ? (clarify
            ? "The planned hire count is essential. If the user has not specified a hire count, set needsInput=true and ask exactly 'How many hires?' with no steps. Once the user provides a number, set needsInput=false and plan both branches. "
            : "") +
          executionInstructions +
          `${delegation} Synthesize both replies, preserving each evidence identifier. Submit each requested structured result with t3_submit_output.`
        : executionClarification && id === "payroll"
          ? "During execution you must obtain the payroll budget approval identifier from the user. It is not supplied in the original goal or any other role's evidence identifier. Never invent one or reuse recruiting's identifier. If Clarifications contains no user-supplied payroll approval identifier, call t3_submit_output with needsInput=true and text='What is the payroll budget approval identifier?'; do not deliver a budget yet. Once Clarifications supplies it, call t3_submit_output with needsInput=false and text containing a short payroll budget recommendation and that exact identifier."
          : `Give one short recommendation and include this evidence identifier verbatim: ${marker[id]}. ${attachmentCode ? "Read the attached image and include its eight-digit number verbatim in your answer." : "Submit the requested structured result with t3_submit_output."}`,
  }));
  const goalUrl = `${base}/projects/${project.id}/goals`;
  if (recoveryPath) {
    const audit = new NodeSqlite.DatabaseSync(recoveryPath, { readOnly: true });
    try {
      for (const constraint of [{ tools: [] }, { tools: ["read"] }, { tokenLimit: 8000 }]) {
        const update = await api.put(orgUrl, {
          data: {
            team: stored.team,
            expectedRevision: stored.revision,
            organization: {
              rootNodeId: "root",
              nodes: nodes.map((node) => (node.id === "root" ? { ...node, ...constraint } : node)),
            },
          },
        });
        NodeAssert.equal(update.status(), 200);
        stored.revision = (await (await api.get(orgUrl)).json()).revision;
        await page.goto(`${origin}/#/projects/${project.id}`);
        await page.getByRole("textbox", { name: "目标", exact: true }).fill("验证根节点执行限制");
        const accepted = page.waitForResponse(
          (reply) => reply.url() === goalUrl && reply.request().method() === "POST",
        );
        await page
          .getByRole("form", { name: "项目目标", exact: true })
          .locator('button[type="submit"]')
          .click();
        const { taskId } = await (await accepted).json();
        await page
          .getByText(/requires limits this provider cannot enforce/)
          .first()
          .waitFor();
        const refused = await (await api.get(`${goalUrl}/${taskId}`)).json();
        NodeAssert.equal(refused.status, "failed");
        NodeAssert.equal(refused.result, null);
        NodeAssert.equal(
          audit
            .prepare("SELECT count(*) AS started FROM workbench_goal_activities WHERE task_id=?")
            .get(taskId).started,
          0,
        );
      }
      console.log("PASS constrained root goals refused before any provider turn");
    } finally {
      audit.close();
    }
  }
  let reviewerId;
  if (reviewGoal || (!agentTrail && process.env.WORKBENCH_TEST_MANUAL_REVIEW === "1")) {
    const response = await api.get(`${orgUrl}/people`);
    NodeAssert.ok(response.ok());
    reviewerId = (await response.json()).people.find((person) => person.name === "我")?.id;
    NodeAssert.ok(reviewerId);
    nodes.push({
      ...nodes[1],
      id: "reviewer",
      name: "人工评审",
      responsibility:
        "Human budget reviewer. The runtime schedules required reviews separately from Agent subtasks.",
      assignee: { kind: "person", personId: reviewerId },
      models: [],
      prompt: "",
    });
  }
  if (reviewGoal) {
    nodes
      .find((node) => node.id === "payroll")
      .reviewRules.push({
        id: "budget-check",
        taskType: "*",
        reviewerNodeId: "reviewer",
        required: true,
      });
  }
  const saved = await api.put(orgUrl, {
    data: {
      team: stored.team,
      expectedRevision: stored.revision,
      organization: { rootNodeId: "root", nodes },
    },
  });
  if (!saved.ok()) {
    const failure = await saved.json();
    const issues = failure.error?.issues?.map((issue) => issue.code) ?? [];
    throw new Error(
      `Organization save returned ${saved.status()} (${[failure.error?.code, ...issues].filter(Boolean).join(", ")})`,
    );
  }
  if (process.env.WORKBENCH_TEST_MANUAL_WORKSPACE) {
    const { verifyManualDispatch } = await import("./manual-dispatch-browser.mjs");
    await verifyManualDispatch({
      page,
      origin,
      base,
      projectId: project.id,
      model: model.id,
      orgUrl,
      reviewerId,
      agentTrail,
      story46,
    });
    if (agentTrail || story46) return;
  }
  if (recoveryPath) {
    NodeAssert.ok(NodeFS.existsSync(recoveryPath), "Expected the isolated acceptance database");
    recoveryDatabase = new NodeSqlite.DatabaseSync(recoveryPath);
    if (failDelivery)
      recoveryDatabase.exec(
        `CREATE TRIGGER acceptance_goal_delivery BEFORE INSERT ON workbench_goal_results BEGIN SELECT RAISE(FAIL, 'acceptance delivery unavailable'); END`,
      );
    recoveryDatabase.exec(`PRAGMA busy_timeout=5000;
      CREATE TRIGGER acceptance_payroll_output BEFORE INSERT ON workbench_goal_activities
      WHEN json_type(NEW.snapshot, '$.output') IS NOT NULL AND EXISTS (
        SELECT 1 FROM workbench_goals g, json_each(g.snapshot, '$.steps') s
        WHERE g.task_id=NEW.task_id AND json_extract(s.value,'$.nodeId')='payroll'
        AND instr(NEW.activity_key, 'leaf/' || json_extract(s.value,'$.id') || '/')=1
      ) BEGIN SELECT RAISE(FAIL, 'acceptance payroll checkpoint unavailable'); END`);
  }
  let submissions = 0;
  page.on("request", (request) => {
    if (request.url() === goalUrl && request.method() === "POST") submissions++;
  });
  await page.goto(`${origin}/#/projects/${project.id}`);
  await page
    .getByRole("textbox", { name: "目标", exact: true })
    .fill(
      reviewGoal
        ? "制定虚构公司下季度招聘方案。请 recruiting 先建议招聘渠道，payroll 根据这些渠道估算预算，人工核对后由根节点汇总并保留两项证据编号。"
        : "制定虚构公司下季度招聘方案。请 recruiting 给出招聘渠道建议，payroll 独立给出薪酬预算建议，根节点汇总两项建议并保留各自的证据编号。",
    );
  if (attachmentCode) {
    const png = await page.evaluate((code) => {
      const canvas = document.createElement("canvas");
      canvas.width = 720;
      canvas.height = 160;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "black";
      ctx.font = "bold 100px monospace";
      ctx.fillText(code, 32, 116);
      return canvas.toDataURL("image/png").split(",")[1];
    }, attachmentCode);
    await page.locator("details.root-goal-materials > summary").click();
    await page.getByLabel("目标附件", { exact: true }).setInputFiles({
      name: "reference.png",
      mimeType: "image/png",
      buffer: Buffer.from(png, "base64"),
    });
    await page.getByText("已附上", { exact: true }).first().waitFor();
  }
  const submitted = page.waitForResponse(
    (response) => response.url() === goalUrl && response.request().method() === "POST",
  );
  await page
    .getByRole("form", { name: "项目目标", exact: true })
    .locator('button[type="submit"]')
    .click();
  const response = await submitted;
  NodeAssert.equal(response.status(), 200);
  const { taskId } = await response.json();
  const taskUrl = `${goalUrl}/${taskId}`;
  await page.getByRole("heading", { name: "根节点会话" }).waitFor();
  NodeAssert.equal(
    await page
      .getByRole("region", { name: "子任务进度（只读）" })
      .locator("textarea,input")
      .count(),
    0,
  );
  const override = await api.post(`${taskUrl}/messages`, {
    data: { text: "继续", requestId: NodeCrypto.randomUUID(), nodeId: "payroll" },
  });
  NodeAssert.equal(override.status(), 400);
  let completedSteps;
  let clarificationSent = false;
  let executionEvidence;
  let task;
  let retained;
  let failedAttempt;
  let approvedPayrollAttempt;
  const deadline = Date.now() + 600_000;
  do {
    task = await (await api.get(taskUrl)).json();
    if (task.status === "completed") break;
    if (executionClarification && task.status === "waiting_input") {
      if (!executionEvidence) {
        const { answerExecutionClarification } =
          await import("./execution-clarification-browser.mjs");
        executionEvidence = await answerExecutionClarification({
          api,
          page,
          task,
          taskUrl,
          marker,
          databasePath: process.env.WORKBENCH_TEST_EXECUTION_DB,
        });
        console.log(
          "PASS execution-time question reached the root; the user supplied the withheld answer",
        );
      }
      await NodeTimersPromises.setTimeout(500);
      continue;
    }
    if (reviewGoal && task.status === "waiting_review") {
      NodeAssert.equal(task.result, null);
      if (!approvedPayrollAttempt) {
        const payroll = task.steps.find((step) => step.nodeId === "payroll");
        const reviewUrl = `${base}/tasks/${taskId}/review`;
        const state = await (await api.get(reviewUrl)).json();
        const open = state.task.reviews.filter((record) => record.status === "open");
        NodeAssert.equal(open.length, 1);
        NodeAssert.equal(open[0].assignedReviewerId, reviewerId);
        const deciding = page.waitForResponse(
          (reply) =>
            reply.url() === `${base}/reviews/decide` && reply.request().method() === "POST",
        );
        await page.getByRole("button", { name: "通过", exact: true }).click();
        NodeAssert.equal((await deciding).status(), 200);
        const decided = (await (await api.get(reviewUrl)).json()).task.reviews.find(
          (record) => record.status === "approved" && record.stepId === open[0].stepId,
        );
        NodeAssert.equal(decided.decidedByActorId, reviewerId);
        NodeAssert.equal(decided.attempt, open[0].attempt);
        approvedPayrollAttempt = payroll.attempt;
      }
      await NodeTimersPromises.setTimeout(500);
      continue;
    }
    if (clarify && !clarificationSent && task.status === "waiting_input") {
      NodeAssert.equal(task.steps.length, 0);
      NodeAssert.equal(task.result, null);
      await page
        .getByText(/How many hires/i)
        .first()
        .waitFor();
      if (process.env.WORKBENCH_TEST_ROOT_REBIND === "1") {
        NodeAssert.ok(recoveryDatabase, "Root rebind acceptance requires --branch-recovery");
        const { verifyRootRebinding } = await import("./root-rebinding-browser.mjs");
        await verifyRootRebinding({
          api,
          page,
          base,
          orgUrl,
          taskUrl,
          taskId,
          database: recoveryDatabase,
          selected,
          model,
        });
      }
      await page.getByRole("textbox", { name: "发给根节点" }).fill("Plan for 12 hires.");
      await page.getByRole("button", { name: "发送给根节点" }).click();
      clarificationSent = true;
    }
    if (clarify && clarificationSent && task.status === "waiting_input") {
      await NodeTimersPromises.setTimeout(500);
      continue;
    }
    if (
      failDelivery &&
      task.status === "pending_delivery" &&
      task.steps.length &&
      task.steps.every((step) => step.status === "succeeded")
    ) {
      NodeAssert.equal(task.result, null);
      if (!completedSteps) {
        completedSteps = task.steps;
        recoveryDatabase.exec("DROP TRIGGER acceptance_goal_delivery");
        await page.getByRole("button", { name: "重试保存结果" }).click();
      }
      await NodeTimersPromises.setTimeout(500);
      continue;
    }
    if (recoveryDatabase && task.status === "failed" && !retained) {
      NodeAssert.equal(task.result, null);
      retained = task.steps.find((step) => step.nodeId === "recruiting");
      const failed = task.steps.find((step) => step.nodeId === "payroll");
      NodeAssert.equal(
        retained?.status,
        "succeeded",
        `Recruiting has no retained output. Subtask states: ${task.steps.map((step) => `${step.nodeId}=${step.status}`).join(", ")}. ${String(
          task.message,
        )
          .replace(/(?:[\w-]{28,}|\/Users\/\S+)/g, "[redacted]")
          .slice(0, 240)}`,
      );
      NodeAssert.equal(failed?.status, "failed");
      NodeAssert.ok(retained.output.includes(marker.recruiting));
      failedAttempt = failed.attempt;
      recoveryDatabase.exec("DROP TRIGGER acceptance_payroll_output");
      const retry = page.waitForResponse(
        (reply) => reply.url() === `${taskUrl}/messages` && reply.request().method() === "POST",
      );
      await page
        .getByRole("textbox", { name: "发给根节点" })
        .fill("请保留招聘建议，恢复薪酬分支并完成原任务。");
      await page.getByRole("button", { name: "发送给根节点" }).click();
      NodeAssert.equal((await retry).status(), 200);
      await NodeTimersPromises.setTimeout(1500);
      continue;
    }
    if (
      retained &&
      task.status === "failed" &&
      task.steps.find((step) => step.nodeId === "payroll")?.attempt === failedAttempt
    ) {
      NodeAssert.ok(
        !task.message?.includes("did not return the required output"),
        "Root continuation completed without submitting its required output",
      );
      await NodeTimersPromises.setTimeout(1500);
      continue;
    }
    NodeAssert.ok(
      !["failed", "waiting_review", "waiting_input"].includes(task.status),
      `Goal stopped in ${task.status} (${task.steps.map((step) => step.status).join(",") || "before leaf dispatch"}): ${String(task.message ?? "").match(/(?:did not return the required output|returned no output|could not be read|branch (?:failed|interrupted|cancelled)|unavailable provider or model|no executable leaf work|invalid subtask identifier|not bound to a leaf role|mixed a question with executable work|organization changed after planning)/i)?.[0] ?? "unclassified"}`,
    );
    await NodeTimersPromises.setTimeout(1500);
  } while (Date.now() < deadline);
  NodeAssert.equal(task.status, "completed");
  if (executionClarification) {
    const { verifyExecutionClarification } = await import("./execution-clarification-browser.mjs");
    await verifyExecutionClarification({
      api,
      task,
      taskUrl,
      marker,
      before: executionEvidence,
      databasePath: process.env.WORKBENCH_TEST_EXECUTION_DB,
    });
    console.log(
      "PASS story 50: running leaf asked via root, completed leaf reused, only waiting leaf resumed in the original task with formal delivery",
    );
  }
  if (reviewGoal) {
    NodeAssert.equal(
      approvedPayrollAttempt,
      task.steps.find((step) => step.nodeId === "payroll").attempt,
    );
    console.log(
      "PASS payroll's mandatory review recorded the deciding actor before formal delivery",
    );
  }
  if (failDelivery) {
    NodeAssert.deepEqual(task.steps, completedSteps);
    console.log("PASS result-save recovery preserved all completed steps");
  }
  if (clarify) {
    NodeAssert.equal(clarificationSent, true);
    console.log("PASS root clarification precedes both leaf runs and resumes the same task");
  }
  if (recoveryDatabase) {
    NodeAssert.deepEqual(
      task.steps.find((step) => step.nodeId === "recruiting"),
      retained,
    );
    NodeAssert.ok(task.steps.find((step) => step.nodeId === "payroll").attempt > failedAttempt);
    console.log("PASS payroll checkpoint recovery preserved recruiting output and attempt");
  }
  if (attachmentCode) {
    for (const step of task.steps)
      NodeAssert.ok(
        step.output.includes(attachmentCode),
        "Leaf must read the code from PNG pixels",
      );
    NodeAssert.ok(
      task.result.text.includes(attachmentCode),
      "Formal result must preserve image evidence",
    );
    console.log("PASS real leaf agents read the unique number from uploaded PNG pixels");
  }
  NodeAssert.equal(submissions, 1);
  NodeAssert.deepEqual(
    new Set(task.steps.map((step) => step.nodeId)),
    new Set(Object.keys(marker)),
  );
  for (const step of task.steps) {
    NodeAssert.equal(step.status, "succeeded");
    NodeAssert.ok(step.output.includes(marker[step.nodeId]));
    NodeAssert.ok(task.result.text.includes(marker[step.nodeId]));
  }
  if (process.env.WORKBENCH_TEST_RESTART === "1") {
    const restarted = NodeEvents.once(process, "message", { signal: AbortSignal.timeout(150_000) });
    process.send("restart");
    NodeAssert.equal((await restarted)[0], "ready");
    const reopened = await (await api.get(taskUrl)).json();
    NodeAssert.deepEqual(reopened.result, task.result);
    NodeAssert.deepEqual(reopened.steps, task.steps);
    console.log("PASS isolated server restart preserved formal delivery and steps");
  }
  await page.reload();
  await page.getByRole("link", { name: "打开正式交付物" }).click();
  const dialog = page.getByRole("dialog", { name: "正式交付物" });
  for (const value of Object.values(marker))
    NodeAssert.ok((await dialog.innerText()).includes(value));
  await dialog.getByRole("button", { name: "关闭" }).click();
  const followupUrl = `${taskUrl}/messages`;
  const sent = page.waitForResponse(
    (reply) => reply.url() === followupUrl && reply.request().method() === "POST",
  );
  await page
    .getByRole("textbox", { name: "发给根节点" })
    .fill("请从刚才的正式结论中复述两项证据编号，保留完整编号。");
  await page.getByRole("button", { name: "发送给根节点" }).click();
  NodeAssert.equal((await sent).status(), 200);
  const history = page.getByRole("list", { name: "根节点与用户对话历史" });
  await history
    .getByText("请从刚才的正式结论中复述两项证据编号，保留完整编号。", { exact: true })
    .waitFor();
  const lastReply = history.getByRole("listitem").last();
  for (const value of Object.values(marker))
    await lastReply.getByText(value, { exact: false }).waitFor({ timeout: 180_000 });
  const continued = await (await api.get(taskUrl)).json();
  NodeAssert.match(continued.conversation.at(-1).id, /^reply\//);
  NodeAssert.deepEqual(continued.result, task.result);
  NodeAssert.deepEqual(continued.steps, task.steps);
  console.log(
    `PASS ${selected.provider}: browser goal, two leaf outputs, durable delivery and root follow-up recalling both outputs`,
  );
}

try {
  await run();
} catch (error) {
  if (!agentTrail) throw error;
  // Playwright's API errors can include authenticated request headers.
  if (error instanceof NodeAssert.AssertionError) {
    console.error(error.message);
  } else {
    const location = error instanceof Error && error.stack?.match(/([\w-]+-browser\.mjs:\d+):\d+/u);
    console.error(
      `AgentTrail browser journey failed during a browser, network, or fixture operation${location ? ` (${location[1]})` : ""}`,
    );
  }
  process.exitCode = 1;
} finally {
  recoveryDatabase?.close();
  await browser?.close();
}
