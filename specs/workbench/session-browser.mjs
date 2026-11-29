import * as NodeAssert from "node:assert/strict";
import * as NodeModule from "node:module";

const require = NodeModule.createRequire(import.meta.url);
const { chromium } = require(process.env.WORKBENCH_PLAYWRIGHT ?? "playwright");
const origin = process.env.WORKBENCH_TEST_ORIGIN;
const credential = process.env.WORKBENCH_TEST_CREDENTIAL;
NodeAssert.ok(origin && credential, "Set the isolated test origin and its T3 pairing credential");
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const anonymous = await page.request.get(`${origin}/api/workbench/teams`);
  NodeAssert.equal(anonymous.status(), 401, "The T3 server must authenticate team reads");
  await page.goto(origin);
  await page.getByRole("combobox", { name: "Language", exact: true }).selectOption("zh");
  await page.getByRole("heading", { name: "连接工作台" }).waitFor();
  await page.getByLabel("配对凭据").fill("invalid-test-credential");
  await page.getByRole("button", { name: "连接", exact: true }).click();
  await page.getByRole("alert").waitFor();
  const paired = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/auth/browser-session" && response.status() === 200,
  );
  await page.goto(`${origin}/pair#token=${encodeURIComponent(credential)}`);
  await paired;
  await page.waitForFunction(() => !location.href.includes("token="));
  const session = await page.request.get(`${origin}/api/auth/session`);
  NodeAssert.equal((await session.json()).authenticated, true);
  const teamReply = await page.request.post(`${origin}/api/workbench/teams`, {
    data: { requestId: "browser-team", name: "验收团队" },
  });
  NodeAssert.equal(teamReply.status(), 201);
  const team = await teamReply.json();
  const projectInput = { requestId: "browser-project", teamId: team.id, name: " 招聘运营 " };
  const projectReply = await page.request.post(`${origin}/api/workbench/projects`, {
    data: projectInput,
  });
  NodeAssert.equal(projectReply.status(), 201);
  const project = await projectReply.json();
  NodeAssert.equal(project.name, "招聘运营");
  const replay = await page.request.post(`${origin}/api/workbench/projects`, {
    data: projectInput,
  });
  NodeAssert.equal((await replay.json()).id, project.id);
  const update = await page.request.put(`${origin}/api/workbench/projects/${project.id}`, {
    data: { name: "招聘运营二期", teamId: null, workDirectory: null },
  });
  NodeAssert.equal(update.status(), 200);
  const unassigned = await page.request.get(`${origin}/api/workbench/projects?unassigned=true`);
  NodeAssert.ok(
    (await unassigned.json()).projects.some(
      (item) => item.id === project.id && item.name === "招聘运营二期",
    ),
  );
  const totals = await page.request.get(`${origin}/api/workbench/summary`);
  NodeAssert.equal(totals.status(), 200);
  NodeAssert.deepEqual(await totals.json(), { teams: 1, projects: 1, tasks: 0 });
  const queue = await page.request.get(`${origin}/api/workbench/reviews`);
  NodeAssert.equal(queue.status(), 200);
  NodeAssert.deepEqual(await queue.json(), { reviews: [] });
  await page.reload();
  const refreshed = await page.request.get(`${origin}/api/auth/session`);
  NodeAssert.equal((await refreshed.json()).authenticated, true);
  NodeAssert.equal(await page.getByRole("heading", { name: "连接工作台" }).count(), 0);
  await page.getByRole("heading", { name: "团队总览" }).waitFor();
  await page.getByRole("button", { name: "组织架构" }).click();
  await page.getByLabel("团队描述", { exact: true }).fill("通过工作台更新的团队描述");
  await page.getByRole("button", { name: "保存团队" }).click();
  const organizationUrl = `${origin}/api/workbench/teams/${team.id}/organization`;
  await page.waitForFunction(
    async (url) => (await (await fetch(url)).json()).revision === 1,
    organizationUrl,
  );
  const stored = await (await page.request.get(organizationUrl)).json();
  NodeAssert.equal(stored.team.description, "通过工作台更新的团队描述");
  const stale = await page.request.put(organizationUrl, {
    data: { expectedRevision: 0, team: stored.team, organization: stored.organization },
  });
  NodeAssert.equal(stale.status(), 409);
  await page.reload();
  await page.getByRole("link", { name: "查看项目 →" }).click();
  await page.getByRole("heading", { name: "验收团队的项目" }).waitFor();
  await page.getByRole("link", { name: "新建项目" }).click();
  await page.getByLabel("项目名称").fill("浏览器创建的项目");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("heading", { name: "浏览器创建的项目" }).waitFor();
  await page.getByRole("button", { name: "项目设置" }).click();
  await page.getByLabel("项目名称").fill("浏览器更新的项目");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("heading", { name: "浏览器更新的项目" }).waitFor();
  await page.reload();
  await page.getByRole("heading", { name: "浏览器更新的项目" }).waitFor();
  await page.getByRole("link", { name: "返回项目列表" }).click();
  await page.getByRole("heading", { name: "验收团队的项目" }).waitFor();
  await page.getByRole("link", { name: "浏览器更新的项目" }).click();
  await page.getByRole("link", { name: "新建任务工作流", exact: true }).click();
  await page.getByRole("textbox", { name: "工作内容" }).fill("为本周招聘活动制作简报");
  await page.locator('input[type="file"]').setInputFiles({
    name: "招聘说明.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("持久化材料验收"),
  });
  const createdWorkflow = page.waitForResponse(
    (res) => res.request().method() === "POST" && /\/workflows$/.test(res.url()),
  );
  await page.getByRole("button", { name: "创建工作流草稿 →" }).click();
  const workflowReply = await createdWorkflow;
  NodeAssert.equal(workflowReply.ok(), true);
  const { value: draft } = await workflowReply.json();
  NodeAssert.equal(draft.materials[0].fileName, "招聘说明.txt");
  await page.getByRole("button", { name: "历史版本" }).waitFor();
  await page.reload();
  await page.getByRole("button", { name: "历史版本" }).waitFor();
  console.log("PASS project file upload, workflow creation and editor reload");
  console.log(
    "PASS T3 authentication, team overview, project navigation, creation, update and persistence after reload",
  );
} finally {
  await browser.close();
}
