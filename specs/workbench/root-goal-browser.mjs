import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.WORKBENCH_PLAYWRIGHT ?? "playwright");
const origin = process.env.WORKBENCH_TEST_ORIGIN;
const credential = process.env.WORKBENCH_TEST_CREDENTIAL;
assert.ok(origin && credential);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const api = page.request;
  assert.equal(
    (await api.post(`${origin}/api/auth/browser-session`, { data: { credential } })).status(),
    200,
  );
  const base = `${origin}/api/workbench`;
  const teamReply = await api.post(`${base}/teams`, {
    data: { requestId: randomUUID(), name: "目标验收团队" },
  });
  assert.equal(teamReply.status(), 201);
  const team = await teamReply.json();
  const projectReply = await api.post(`${base}/projects`, {
    data: { requestId: randomUUID(), teamId: team.id, name: "目标验收项目", workDirectory: null },
  });
  assert.equal(projectReply.status(), 201);
  const project = await projectReply.json();
  const provider = process.env.WORKBENCH_TEST_PROVIDER;
  let selected;
  for (let i = 0; i < 60 && !selected; i++) {
    const catalog = await api.get(`${base}/agents`);
    assert.equal(catalog.status(), 200);
    const { instances } = await catalog.json();
    const requested = instances.find((instance) => instance.provider === provider);
    if (
      requested &&
      i % 10 === 1 &&
      (!requested.available || !requested.models.some((entry) => entry.verified))
    ) {
      const url = `${base}/agents/${encodeURIComponent(requested.instanceId)}`;
      if (!requested.enabled)
        assert.equal((await api.post(`${url}/enabled`, { data: { enabled: true } })).status(), 200);
      assert.equal((await api.post(`${url}/check`, { data: {} })).status(), 200);
    }
    selected = instances.find(
      (instance) =>
        instance.available &&
        (!provider || instance.provider === provider) &&
        instance.models.some((model) => model.verified),
    );
    if (!selected) await delay(1000);
  }
  assert.ok(selected, `No verified model for ${provider ?? "any local provider"}`);
  const models = selected.models.filter((entry) => entry.verified);
  const model =
    models.find((entry) => entry.enabled && /haiku|mini|flash/i.test(entry.id)) ??
    models.find((entry) => entry.enabled) ??
    models.find((entry) => /haiku|mini|flash/i.test(entry.id)) ??
    models[0];
  if (!model.enabled) {
    const url = `${base}/agents/${encodeURIComponent(selected.instanceId)}/models/${encodeURIComponent(model.id)}`;
    assert.equal((await api.patch(url, { data: { enabled: true } })).status(), 200);
  }
  const orgUrl = `${base}/teams/${team.id}/organization`;
  const stored = await (await api.get(orgUrl)).json();
  const marker = { research: randomUUID(), budget: randomUUID() };
  const nodes = ["root", "research", "budget"].map((id) => ({
    id,
    name: id,
    type: "role",
    responsibility: id,
    parentIds: id === "root" ? [] : ["root"],
    assignee: { kind: "agent", instanceId: selected.instanceId },
    reviewRules: [],
    tools: [],
    models: [model.id],
    tokenLimit: null,
    prompt:
      id === "root"
        ? "Delegate exactly one independent step to each leaf. Synthesize both replies, preserving each evidence identifier. Use no tools."
        : `Give one short recommendation and include this evidence identifier verbatim: ${marker[id]}. Use no tools.`,
  }));
  const saved = await api.put(orgUrl, {
    data: {
      team: stored.team,
      expectedRevision: stored.revision,
      organization: { rootNodeId: "root", nodes },
    },
  });
  assert.equal(saved.status(), 200);
  const goalUrl = `${base}/projects/${project.id}/goals`;
  let submissions = 0;
  page.on("request", (request) => {
    if (request.url() === goalUrl && request.method() === "POST") submissions++;
  });
  await page.goto(`${origin}/#/projects/${project.id}`);
  await page
    .getByRole("textbox", { name: "目标", exact: true })
    .fill(
      "为虚构的招聘活动做一份简报。请 research 提出触达建议，budget 提出预算建议，根节点汇总两项建议并保留各自的证据编号。",
    );
  const submitted = page.waitForResponse(
    (response) => response.url() === goalUrl && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "交给根节点", exact: true }).click();
  const response = await submitted;
  assert.equal(response.status(), 200);
  const { taskId } = await response.json();
  const taskUrl = `${goalUrl}/${taskId}`;
  await page.getByRole("heading", { name: "根节点会话" }).waitFor();
  assert.equal(
    await page
      .getByRole("region", { name: "子任务进度（只读）" })
      .locator("textarea,input")
      .count(),
    0,
  );
  const override = await api.post(`${taskUrl}/messages`, {
    data: { text: "继续", requestId: randomUUID(), nodeId: "budget" },
  });
  assert.equal(override.status(), 400);
  let task;
  const deadline = Date.now() + 600_000;
  do {
    task = await (await api.get(taskUrl)).json();
    if (task.status === "completed") break;
    assert.ok(
      !["failed", "waiting_review", "waiting_input"].includes(task.status),
      `Goal stopped in ${task.status}`,
    );
    await delay(1500);
  } while (Date.now() < deadline);
  assert.equal(task.status, "completed");
  assert.equal(submissions, 1);
  assert.deepEqual(new Set(task.steps.map((step) => step.nodeId)), new Set(Object.keys(marker)));
  for (const step of task.steps) {
    assert.equal(step.status, "succeeded");
    assert.ok(step.output.includes(marker[step.nodeId]));
    assert.ok(task.result.text.includes(marker[step.nodeId]));
  }
  await page.reload();
  await page.getByRole("link", { name: "打开正式交付物" }).click();
  const dialog = page.getByRole("dialog", { name: "正式交付物" });
  for (const value of Object.values(marker)) assert.ok((await dialog.innerText()).includes(value));
  await dialog.getByRole("button", { name: "关闭" }).click();
  const followupUrl = `${taskUrl}/messages`;
  const sent = page.waitForResponse(
    (reply) => reply.url() === followupUrl && reply.request().method() === "POST",
  );
  await page
    .getByRole("textbox", { name: "发给根节点" })
    .fill("请从刚才的正式结论中复述两项证据编号，保留完整编号。");
  await page.getByRole("button", { name: "发送给根节点" }).click();
  assert.equal((await sent).status(), 200);
  const history = page.getByRole("list", { name: "根节点与用户对话历史" });
  await history
    .getByText("请从刚才的正式结论中复述两项证据编号，保留完整编号。", { exact: true })
    .waitFor();
  const lastReply = history.getByRole("listitem").last();
  for (const value of Object.values(marker))
    await lastReply.getByText(value, { exact: false }).waitFor({ timeout: 180_000 });
  const continued = await (await api.get(taskUrl)).json();
  assert.match(continued.conversation.at(-1).id, /^reply\//);
  assert.deepEqual(continued.result, task.result);
  assert.deepEqual(continued.steps, task.steps);
  console.log(
    `PASS ${selected.provider}: browser goal, two leaf outputs, durable delivery and root follow-up recalling both outputs`,
  );
} finally {
  await browser.close();
}
