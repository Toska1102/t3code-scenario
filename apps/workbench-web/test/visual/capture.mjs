import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as NodeAssert from "node:assert/strict";
import { boards } from "./boards.mjs";

const root = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../../..",
);
const app = NodePath.resolve(root, "apps/workbench-web");
const { values } = NodeUtil.parseArgs({
  options: {
    reference: {
      type: "string",
      default: NodePath.resolve(
        root,
        "../t3code-core-study/.scratch/agent-team-workbench/reference",
      ),
    },
    out: { type: "string", default: "/private/tmp/workbench-visual" },
    "audit-only": { type: "boolean", default: false },
    "capture-only": { type: "boolean", default: false },
  },
});
const out = NodePath.resolve(values.out);
await NodeFSP.mkdir(out, { recursive: true });
const report = {
  scope:
    "Unmodified ProductApp production mounts and CSS over isolated HTTP/application-service fixtures, including ManualDispatch and ManualTask. Not a live-server execution proof.",
  date: new Date().toISOString(),
  revision: NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim(),
  dirty: Boolean(
    NodeChildProcess.execFileSync("git", ["status", "--porcelain"], {
      cwd: root,
      encoding: "utf8",
    }).trim(),
  ),
  status: "not-captured",
  thresholds: { channel: 24, changedRatio: 0.05, geometryPixels: 2 },
  intentionalDifferences: [
    "Revised root-goal first entry and read-only leaf progress replace the original workflow-first/leaf composer interaction.",
    "Reference PNG annotations are included in the unmasked comparison; no mismatch is silently ignored.",
  ],
  boards: [],
  checks: [],
};
const digest = (bytes) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
for (const board of boards) {
  const html = await NodeFSP.readFile(
    NodePath.resolve(root, "docs/design-html", `${board.id}.html`),
  );
  const geometryBytes = await NodeFSP.readFile(
    NodePath.resolve(values.reference, `${board.id}.json`),
  );
  const geometry = JSON.parse(geometryBytes);
  const png = await NodeFSP.readFile(NodePath.resolve(values.reference, `${board.id}.png`));
  if (png.toString("hex", 0, 8) !== "89504e470d0a1a0a") throw new Error(`${board.id}: not PNG`);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (geometry[0].width !== width || geometry[0].height !== height)
    throw new Error(`${board.id}: PNG/geometry size mismatch`);
  if (!html.includes(Buffer.from(geometry[0].name)))
    throw new Error(`${board.id}: board root absent from HTML export`);
  report.boards.push({
    ...board,
    width,
    height,
    name: geometry[0].name,
    hashes: { html: digest(html), geometry: digest(geometryBytes), png: digest(png) },
    geometry,
  });
}
async function saveReport() {
  await NodeFSP.writeFile(NodePath.resolve(out, "report.json"), JSON.stringify(report, null, 2));
}
await saveReport();
if (values["audit-only"]) {
  console.log(
    `Audited ${report.boards.length} board triplets; no browser verification performed. ${NodePath.resolve(out, "report.json")}`,
  );
} else {
  let server;
  let browser;
  try {
    const { createServer } = await import("vite-plus");
    const { chromium } = await import("playwright");
    const { nativeOrganization } = await import("./nativeOrganization.ts");
    const { createNativeFixtures } = await import("./nativeFixtures.ts");
    const { buildDemoProject } = await import("../../src/workbench/task-detail/fixtures.ts");
    let native = await createNativeFixtures();
    const sample = buildDemoProject();
    const tasks = sample.tasks.map((task, index) => ({ ...task, taskId: `task-${index + 1}` }));
    const taskSnapshots = new Map(
      sample.tasks.map((task, index) => {
        const snapshot = sample.snapshots.get(task.taskId);
        const taskId = tasks[index].taskId;
        return [
          taskId,
          {
            ...snapshot,
            taskId,
            conversations: snapshot.conversations.map((entry) => ({
              label: entry.scope.kind === "project-assistant" ? "根节点会话" : entry.label,
              scope: { ...entry.scope, projectId: "recruiting", taskId },
            })),
          },
        ];
      }),
    );
    const { createOrganizationService } =
      await import("../../../../packages/workbench-core/src/teams/organization/SaveOrganization.ts");
    const teams = [
      { id: "hr", name: "HR 团队", description: "负责组织发展与人力资源运营" },
      { id: "finance", name: "财务团队", description: "负责预算、核算与费用审批" },
    ];
    let project = {
      id: "recruiting",
      teamId: "hr",
      name: "招聘运营",
      workDirectory: "/workspace/recruiting",
    };
    let organization = {
      revision: 1,
      team: { name: teams[0].name, description: teams[0].description },
      organization: nativeOrganization(),
    };
    const organizationService = createOrganizationService({
      repository: {
        load: async () => structuredClone(organization),
        save: async (_teamId, expectedRevision, data) => {
          if (expectedRevision !== organization.revision) throw new Error("组织修订冲突");
          organization = { ...structuredClone(data), revision: organization.revision + 1 };
          return { revision: organization.revision };
        },
      },
    });
    const receipts = new Map();
    const resultSummary = "简历审核与复核已完成";
    const resultText = "已完成岗位匹配审核，建议安排符合标准的候选人进入下一轮。";
    const resultFile = Buffer.from(`${resultSummary}\n${resultText}\n`);
    const resultFileName = "简历审核结果.txt";
    const rootReply = "我已汇总招聘初审和 HR 总管复核的结论。";
    const leafMessage = "已按岗位要求形成初审记录。";
    const followUpText = "请说明下一轮安排。";
    const createRootConversations = () =>
      new Map(
        tasks.map(({ taskId }) => [
          taskId,
          [
            { id: "initial", role: "user", actorId: "管理员", text: "请汇总本次简历审核。" },
            ...(taskId === "task-1"
              ? [{ id: "reply", role: "assistant", actorId: "root", text: rootReply }]
              : []),
          ],
        ]),
      );
    let rootConversations = createRootConversations();
    const goals = new Map([
      [
        "task-1",
        {
          taskId: "task-1",
          goal: "审核研发岗简历，整理匹配依据，由 HR 总管复核。",
          status: "completed",
          message: null,
          result: { summary: "简历审核完成，已汇总岗位匹配依据与复核结论。" },
          steps: [
            {
              id: "prepare",
              title: "明确岗位审核标准",
              executor: "OD",
              status: "completed",
              dependsOn: [],
            },
            {
              id: "screen",
              title: "初审简历",
              executor: "招聘",
              status: "completed",
              dependsOn: ["prepare"],
            },
            {
              id: "summary",
              title: "汇总待核实项",
              executor: "招聘",
              status: "completed",
              dependsOn: ["prepare"],
            },
            {
              id: "review",
              title: "复核审核建议",
              executor: "HR 总管",
              status: "completed",
              dependsOn: ["screen", "summary"],
            },
          ],
        },
      ],
    ]);
    const httpRequests = [];
    async function body(request) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks).toString() || "{}");
    }
    const fixture = {
      name: "isolated-workbench-visual",
      configureServer(vite) {
        async function handleRequest(request, response, next) {
          const url = new URL(request.url, "http://fixture.invalid");
          const reference = /^\/__reference\/([\w-]+)\.html$/.exec(url.pathname);
          if (reference && boards.some((board) => board.id === reference[1])) {
            response.setHeader("content-type", "text/html; charset=utf-8");
            response.end(
              await NodeFSP.readFile(
                NodePath.resolve(root, "docs/design-html", `${reference[1]}.html`),
              ),
            );
            return;
          }
          if (!url.pathname.startsWith("/api/")) return next();
          httpRequests.push({ method: request.method, path: url.pathname });
          response.setHeader("content-type", "application/json");
          const send = (value, status = 200) => {
            response.statusCode = status;
            response.end(JSON.stringify(value));
          };
          try {
            if (url.pathname === "/api/workbench/teams") return send({ teams });
            if (url.pathname === "/api/workbench/summary")
              return send({ teams: 2, projects: 1, tasks: 3 });
            if (url.pathname === "/api/workbench/projects")
              return send({
                projects: url.searchParams.get("teamId") === "finance" ? [] : [project],
              });
            if (url.pathname === "/api/workbench/projects/recruiting") {
              if (request.method === "PUT") project = { ...project, ...(await body(request)) };
              return send(project);
            }
            if (url.pathname === "/api/workbench/agents")
              return send(await native.agents.getSnapshot());
            const agent =
              /^\/api\/workbench\/agents\/([^/]+)(?:\/(enabled|default|check|models)(?:\/([^/]+))?)?$/.exec(
                url.pathname,
              );
            if (agent) {
              const input = await body(request);
              const id = decodeURIComponent(agent[1]);
              if (!agent[2]) return send(await native.agents.saveInstance(id, input));
              if (agent[2] === "enabled")
                return send(await native.agents.setInstanceEnabled(id, input.enabled));
              if (agent[2] === "default") return send(await native.agents.setDefaultInstance(id));
              if (agent[2] === "check") return send(await native.agents.checkConnection(id, input));
              if (!agent[3]) return send(await native.agents.addCustomModel(id, input.modelId));
              const model = decodeURIComponent(agent[3]);
              return send(
                "favorite" in input
                  ? await native.agents.setModelFavorite(id, model, input.favorite)
                  : await native.agents.setModelEnabled(id, model, input.enabled),
              );
            }
            if (
              url.pathname === "/api/workbench/teams/hr/organization/impact" ||
              url.pathname === "/api/workbench/configuration-impact"
            )
              return send({ nodes: [{ id: "recruit", name: "招聘" }], workflows: [] });
            if (url.pathname === "/api/workbench/workflow-runtime")
              return send({ workflowsEnabled: true });
            if (url.pathname === "/api/workbench/teams/hr/organization/people")
              return send({ people: [{ id: "hr-lead", name: "HR 总管" }] });
            if (url.pathname === "/api/workbench/projects/recruiting/activity")
              return send(native.activity);
            const workflow =
              /^\/api\/workbench\/projects\/recruiting\/workflows\/([^/]+)(?:\/(.*))?$/.exec(
                url.pathname,
              );
            if (workflow) {
              const id = workflow[1];
              const action = workflow[2];
              if (!action) {
                if (request.method === "PUT")
                  return send(await native.workflows.saveDraft((await body(request)).draft));
                return send({
                  project,
                  teamGraph: native.graph,
                  draft: await native.workflows.loadDraft(id),
                  versions: await native.workflows.listHistory(id),
                });
              }
              if (action === "versions") return send(await native.workflows.listHistory(id));
              if (action === "confirm") {
                const input = await body(request);
                return send(
                  await native.workflows.confirmDraft(id, input.draft.revision, input.draft),
                );
              }
              if (action === "generate") return send(await native.workflows.generateSteps(id));
              if (action === "revisions") {
                const input = await body(request);
                return send(
                  await native.workflows.startRevision(id, input.versionNumber, input.revision),
                );
              }
              if (
                id === "resume" &&
                action === "versions/1/dispatch/source" &&
                url.searchParams.get("taskId") === "task-1"
              )
                return send({ fields: {}, materials: [] });
              const versionPath = /^versions\/(\d+)(?:\/(form|dispatch))?$/.exec(action);
              if (versionPath) {
                const version = await native.store.getVersion(id, Number(versionPath[1]));
                if (!version) return send({ error: { message: "未找到工作流版本" } }, 404);
                if (!versionPath[2]) return send(version);
                if (versionPath[2] === "form")
                  return send({
                    title: version.name,
                    description: version.description,
                    fields: version.inputFields.map((field) => ({
                      id: field.key,
                      label: field.label,
                      kind: field.kind,
                      required: field.required,
                      help: field.description,
                    })),
                  });
                if (request.method === "POST") {
                  const input = await body(request);
                  if (!receipts.has(input.requestId)) receipts.set(input.requestId, "task-1");
                  return send({ taskId: receipts.get(input.requestId), runId: "isolated-run-1" });
                }
              }
            }
            if (
              url.pathname === "/api/workbench/projects/recruiting/materials" &&
              request.method === "POST"
            ) {
              let bytes = 0;
              for await (const chunk of request) bytes += chunk.length;
              if (!bytes) return send({ error: { message: "文件为空" } }, 400);
              return send({
                material: {
                  materialId: `fixture-material-${request.headers["idempotency-key"]}`,
                  name: decodeURIComponent(request.headers["x-workbench-filename"]),
                },
              });
            }
            if (url.pathname === "/api/workbench/projects/recruiting/tasks") return send(tasks);
            const taskPath =
              /^\/api\/workbench\/projects\/recruiting\/tasks\/([^/]+)(?:\/(.*))?$/.exec(
                url.pathname,
              );
            if (taskPath && taskSnapshots.has(taskPath[1])) {
              const snapshot = taskSnapshots.get(taskPath[1]);
              if (!taskPath[2]) return send(snapshot);
              if (taskPath[2] === "workflow-version") {
                const pinned = native.activity.tasks.find(
                  (task) => task.id === taskPath[1],
                ).workflow;
                return send({
                  workflowVersionId: `${pinned.id}/v${pinned.version}`,
                  projectId: project.id,
                  teamId: "hr",
                  steps: [],
                });
              }
              if (taskPath[2] === "result" && request.method === "GET") {
                if (snapshot.status !== "done") return send({ taskStatus: "launched" });
                return send({
                  taskStatus: "completed",
                  receipt: {
                    projectId: project.id,
                    taskId: snapshot.taskId,
                    attemptId: "fixture-attempt-1",
                    deliveryId: `fixture-delivery-${snapshot.taskId}`,
                    state: "saved",
                    summary: resultSummary,
                    text: resultText,
                    savedAt: "2026-11-29T08:24:00Z",
                    files: [
                      {
                        materialId: "fixture-result",
                        name: resultFileName,
                        mimeType: "text/plain",
                        sizeBytes: resultFile.length,
                        digest: digest(resultFile),
                      },
                    ],
                  },
                });
              }
              if (
                snapshot.status === "done" &&
                /^materials\/fixture-result(?:\/download)?$/.test(taskPath[2]) &&
                request.method === "GET"
              ) {
                response.setHeader("content-type", "text/plain; charset=utf-8");
                response.end(resultFile);
                return;
              }
              if (taskPath[2] === "root-conversation" && request.method === "GET") {
                return send({
                  taskId: snapshot.taskId,
                  conversation: rootConversations.get(snapshot.taskId),
                  replyPending: false,
                });
              }
              if (taskPath[2] === "root-conversation/messages" && request.method === "POST") {
                const input = await body(request);
                const conversation = rootConversations.get(snapshot.taskId);
                if (!conversation.some((message) => message.id === input.requestId)) {
                  conversation.push({
                    id: input.requestId,
                    role: "user",
                    actorId: "管理员",
                    text: input.text,
                  });
                }
                return send({ taskId: snapshot.taskId }, 202);
              }
              if (taskPath[2] === "execution/result") return send(null);
              if (taskPath[2] === "messages" && request.method === "GET") {
                const step = snapshot.conversations.find(
                  ({ scope }) =>
                    scope.kind === "step-thread" && scope.stepId === url.searchParams.get("stepId"),
                );
                return send({
                  messages: step
                    ? [{ id: "leaf-output", role: "assistant", text: leafMessage, status: "sent" }]
                    : [],
                  nextCursor: null,
                });
              }
              if (taskPath[2] === "events") {
                response.setHeader("content-type", "text/event-stream");
                response.write("event: resync\ndata: {}\n\n");
                return;
              }
            }
            if (/^\/api\/workbench\/tasks\/task-\d+\/review$/.test(url.pathname))
              return send(
                { error: { code: "unknown_task", message: "此样本没有待处理评审" } },
                404,
              );
            if (url.pathname === "/api/workbench/teams/hr/organization") {
              if (request.method === "PUT")
                return send(
                  await organizationService.saveOrganization({
                    teamId: "hr",
                    ...(await body(request)),
                  }),
                );
              return send(organization);
            }
            if (
              url.pathname === "/api/workbench/projects/recruiting/goals" &&
              request.method === "POST"
            ) {
              const input = await body(request);
              let taskId = receipts.get(input.requestId);
              if (!taskId) {
                taskId = `goal-${goals.size + 1}`;
                receipts.set(input.requestId, taskId);
                goals.set(taskId, {
                  taskId,
                  goal: input.goal,
                  status: "completed",
                  message: null,
                  result: "目标已接收。",
                  steps: [],
                });
              }
              return send({ taskId });
            }
            const goal =
              /^\/api\/workbench\/projects\/recruiting\/goals\/([^/]+)(\/messages)?$/.exec(
                url.pathname,
              );
            if (goal && goals.has(goal[1])) return send(goal[2] ? {} : goals.get(goal[1]));
            return send(
              {
                error: {
                  code: "fixture_unhandled",
                  message: `Unimplemented fixture endpoint: ${url.pathname}`,
                },
              },
              404,
            );
          } catch (error) {
            return send({ error: { message: error.message } }, 409);
          }
        }
        vite.middlewares.use((request, response, next) => {
          void handleRequest(request, response, next).catch(next);
        });
      },
    };
    server = await createServer({
      root: app,
      configFile: NodePath.resolve(app, "vite.config.ts"),
      plugins: [fixture],
      server: { host: "127.0.0.1", port: 0, proxy: {}, fs: { allow: [root] } },
    });
    await server.listen();
    const address = server.httpServer.address();
    const origin = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true });
    const comparator = await browser.newPage();
    async function compare(actual, expected, diffPath) {
      const result = await comparator.evaluate(
        async ({ actual, expected, threshold }) => {
          const image = async (base64) => {
            const result = new Image();
            result.src = `data:image/png;base64,${base64}`;
            await result.decode();
            return result;
          };
          const [left, right] = await Promise.all([image(actual), image(expected)]);
          if (left.width !== right.width || left.height !== right.height)
            throw new Error("Comparison dimensions differ");
          const canvas = document.createElement("canvas");
          canvas.width = left.width;
          canvas.height = left.height;
          const context = canvas.getContext("2d", { willReadFrequently: true });
          context.drawImage(left, 0, 0);
          const first = context.getImageData(0, 0, canvas.width, canvas.height);
          context.drawImage(right, 0, 0);
          const second = context.getImageData(0, 0, canvas.width, canvas.height);
          let changed = 0;
          let totalError = 0;
          for (let index = 0; index < first.data.length; index += 4) {
            const delta = Math.max(
              ...[0, 1, 2].map((channel) =>
                Math.abs(first.data[index + channel] - second.data[index + channel]),
              ),
            );
            totalError += delta;
            const different = delta > threshold;
            if (different) changed++;
            first.data[index] = different ? 255 : second.data[index] * 0.2;
            first.data[index + 1] = different ? 30 : second.data[index + 1] * 0.2;
            first.data[index + 2] = different ? 100 : second.data[index + 2] * 0.2;
          }
          context.putImageData(first, 0, 0);
          return {
            changedRatio: changed / (canvas.width * canvas.height),
            meanMaxChannelError: totalError / (canvas.width * canvas.height),
            diff: canvas.toDataURL("image/png").split(",")[1],
          };
        },
        {
          actual: actual.toString("base64"),
          expected: expected.toString("base64"),
          threshold: report.thresholds.channel,
        },
      );
      await NodeFSP.writeFile(diffPath, Buffer.from(result.diff, "base64"));
      delete result.diff;
      return result;
    }
    async function waitForTaskDetail(page) {
      const results = page.getByRole("region", { name: "任务结果", exact: true });
      await results.getByRole("heading", { name: resultSummary, exact: true }).waitFor();
      await results.getByText(resultText, { exact: true }).waitFor();
      await results.getByText(resultFileName, { exact: true }).waitFor();
      await page
        .getByRole("list", { name: "根节点与用户对话历史", exact: true })
        .getByText(rootReply, { exact: true })
        .waitFor();
      await page.getByRole("textbox", { name: "发给根节点", exact: true }).waitFor();
    }

    const pageErrors = [];
    for (const board of report.boards) {
      native = await createNativeFixtures();
      rootConversations = createRootConversations();
      const context = await browser.newContext({
        viewport: { width: board.width, height: board.height },
        deviceScaleFactor: 1,
        locale: "zh-CN",
        timezoneId: "Asia/Shanghai",
        reducedMotion: "reduce",
        colorScheme: "dark",
      });
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      );
      const page = await context.newPage();
      try {
        page.on("pageerror", (error) =>
          pageErrors.push({ board: board.id, message: error.message }),
        );
        await page.goto(`${origin}/test/visual/index.html${board.from ?? board.route}`);
        if (board.from) {
          await page.getByRole("link", { name: "用此流程再派一单", exact: true }).click();
        }
        if (board.selectStep) {
          await page.getByRole("button", { name: "编辑流程", exact: true }).click();
          await page.getByRole("button", { name: "保存草稿", exact: true }).waitFor();
          await page.locator(".wb-node").filter({ hasText: "明确岗位审核标准" }).click();
        }
        if (board.dialog === "organization") {
          await page
            .locator(".product-team-card")
            .first()
            .getByRole("button", { name: "组织架构" })
            .click();
          await page.locator('[data-node-id="recruit"]').click();
        }
        if (board.dialog === "agents") {
          await page.getByRole("button", { name: /^Agent 连接/ }).click();
          await page
            .locator(".agent-connections-sidebar li")
            .filter({ hasText: board.provider })
            .first()
            .getByRole("button")
            .click();
        }
        await page.locator(board.ready).first().waitFor({ state: "visible" });
        if (board.taskDetail) await waitForTaskDetail(page);
        await page.evaluate(async () => {
          await document.fonts.ready;
          await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        });
        const actual = await page.screenshot({
          path: NodePath.resolve(out, `${board.id}.actual.png`),
          animations: "disabled",
        });
        board.runtime = await page.evaluate((anchors) => {
          const rectangles = anchors.map(([name, selector]) => {
            const node = document.querySelector(selector);
            if (!node) return { name, selector, missing: true };
            const { x, y, width, height } = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return {
              name,
              selector,
              x,
              y,
              width,
              height,
              font: style.font,
              fontFamily: style.fontFamily,
              fontSize: style.fontSize,
              fontWeight: style.fontWeight,
              lineHeight: style.lineHeight,
            };
          });
          const unlabeled = [
            ...document.querySelectorAll("input:not([type=hidden]),textarea,select"),
          ]
            .filter(
              (node) =>
                !node.labels?.length &&
                !node.getAttribute("aria-label") &&
                !node.getAttribute("aria-labelledby"),
            )
            .map((node) => ({ tag: node.tagName, name: node.getAttribute("name") }));
          const surface =
            document.querySelector("dialog[open]") ?? document.querySelector(".product-shell");
          const controls = [
            ...surface.querySelectorAll("input:not([type=hidden]), textarea, select, th, td"),
          ].flatMap((node) => {
            const rect = node.getBoundingClientRect();
            if (rect.width < 2 || rect.height < 2 || getComputedStyle(node).clip !== "auto")
              return [];
            const style = getComputedStyle(node);
            return [
              {
                tag: node.tagName,
                type: node.getAttribute("type"),
                name:
                  node.getAttribute("aria-label") ??
                  node.labels?.[0]?.textContent?.trim() ??
                  node.getAttribute("name") ??
                  node.textContent?.trim().slice(0, 80),
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
                fontFamily: style.fontFamily,
                fontSize: style.fontSize,
                lineHeight: style.lineHeight,
                disabled: node.matches(":disabled"),
                readOnly: node.readOnly ?? null,
              },
            ];
          });
          const configuration = document.querySelector("[data-provider]");
          return {
            rectangles,
            controls,
            unlabeled,
            overflow: document.documentElement.scrollWidth > innerWidth,
            font: getComputedStyle(document.querySelector(".product-shell")).fontFamily,
            typography: [...surface.querySelectorAll("h1,h2,h3,h4,label")]
              .filter((node) => node.getBoundingClientRect().width > 2)
              .map((node) => {
                const style = getComputedStyle(node);
                return {
                  text: node.textContent.trim().slice(0, 80),
                  fontFamily: style.fontFamily,
                  fontSize: style.fontSize,
                  fontWeight: style.fontWeight,
                  lineHeight: style.lineHeight,
                };
              }),
            providerConfiguration: configuration
              ? {
                  provider: configuration.getAttribute("data-provider"),
                  launch: [...configuration.querySelectorAll("input,select")].map((node) => ({
                    label: node.getAttribute("aria-label"),
                    value: node.value,
                    placeholder: node.getAttribute("placeholder"),
                  })),
                  models: [...document.querySelectorAll(".agent-model-table tbody tr")].map(
                    (node) => node.textContent.trim(),
                  ),
                }
              : null,
            loadedFontFaces: [...document.fonts].map((font) => ({
              family: font.family,
              status: font.status,
            })),
            externalResourcesBlocked: true,
            dialogs: document.querySelectorAll("dialog[open]").length,
          };
        }, board.anchors);
        board.measurements = board.runtime.rectangles.map((actual) => {
          const expected =
            board.geometry.find((entry) => entry.name === actual.name && !entry.text) ??
            board.geometry.find((entry) => entry.name === actual.name);
          return {
            actual,
            expected,
            maxDelta:
              actual.missing || !expected
                ? null
                : Math.max(
                    ...["x", "y", "width", "height"].map((key) =>
                      Math.abs(actual[key] - expected[key]),
                    ),
                  ),
          };
        });
        board.typographyMeasurements = (board.typography ?? []).map(([name]) => {
          const expected = board.geometry.find((entry) => entry.name === name)?.font;
          const actual = board.runtime.typography.find((entry) => entry.text === name);
          const parsed = /^(\d+) ([\d.]+)px (.+)$/.exec(expected ?? "");
          return {
            name,
            expected,
            actual,
            sizeDelta:
              actual && parsed ? Math.abs(parseFloat(actual.fontSize) - Number(parsed[2])) : null,
            weightMatches: Boolean(actual && parsed && actual.fontWeight === parsed[1]),
          };
        });
        board.controlMeasurements = board.runtime.controls.flatMap((actual) => {
          const provider = board.runtime.providerConfiguration;
          const expectedHeight = provider
            ? actual.tag === "TH"
              ? 60
              : actual.tag === "TD"
                ? 75
                : ["INPUT", "SELECT"].includes(actual.tag)
                  ? 50
                  : undefined
            : board.id === "03-02-dispatch"
              ? actual.tag === "INPUT"
                ? 50
                : actual.tag === "TEXTAREA"
                  ? 100
                  : actual.tag === "TH"
                    ? 62
                    : actual.tag === "TD"
                      ? 70
                      : undefined
              : undefined;
          return expectedHeight === undefined
            ? []
            : [{ actual, expectedHeight, heightDelta: Math.abs(actual.height - expectedHeight) }];
        });
        const fonts = await context.newCDPSession(page);
        try {
          await fonts.send("DOM.enable");
          await fonts.send("CSS.enable");
          const documentNode = await fonts.send("DOM.getDocument");
          let heading = await fonts.send("DOM.querySelector", {
            nodeId: documentNode.root.nodeId,
            selector: "dialog[open] h2",
          });
          if (!heading.nodeId)
            heading = await fonts.send("DOM.querySelector", {
              nodeId: documentNode.root.nodeId,
              selector: ".product-shell h1",
            });
          board.renderedFonts = heading.nodeId
            ? (await fonts.send("CSS.getPlatformFontsForNode", { nodeId: heading.nodeId })).fonts
            : [];
        } finally {
          await fonts.detach();
        }
        const png = await NodeFSP.readFile(NodePath.resolve(values.reference, `${board.id}.png`));
        board.pngComparison = await compare(
          actual,
          png,
          NodePath.resolve(out, `${board.id}.png-diff.png`),
        );
        await page.goto(`${origin}/__reference/${board.id}.html`);
        await page.evaluate(async () => document.fonts.ready);
        const reference = page.locator(`[data-pencil-name=${JSON.stringify(board.name)}]`);
        if ((await reference.count()) !== 1)
          throw new Error(`${board.id}: ambiguous HTML board root`);
        const htmlBaseline = await reference.screenshot({
          path: NodePath.resolve(out, `${board.id}.html.png`),
          animations: "disabled",
        });
        board.htmlComparison = await compare(
          actual,
          htmlBaseline,
          NodePath.resolve(out, `${board.id}.html-diff.png`),
        );
        delete board.geometry;
        await saveReport();
        console.log(
          `${board.id}: PNG ${(board.pngComparison.changedRatio * 100).toFixed(2)}%, HTML ${(board.htmlComparison.changedRatio * 100).toFixed(2)}% changed`,
        );
      } catch (error) {
        board.captureError = error.message;
        console.error(`${board.id}: ${error.message}`);
      } finally {
        await context.close();
        await saveReport();
      }
    }
    async function check(name, route, run, viewport = { width: 1440, height: 1000 }) {
      native = await createNativeFixtures();
      rootConversations = createRootConversations();
      const context = await browser.newContext({
        viewport,
        deviceScaleFactor: 1,
        locale: "zh-CN",
        timezoneId: "Asia/Shanghai",
        reducedMotion: "reduce",
        colorScheme: "dark",
      });
      const page = await context.newPage();
      page.on("pageerror", (error) => pageErrors.push({ check: name, message: error.message }));
      try {
        await context.route("**/*", (request) =>
          new URL(request.request().url()).origin === origin ? request.continue() : request.abort(),
        );
        await page.goto(`${origin}/test/visual/index.html${route}`);
        await run(page);
        report.checks.push({ name, status: "passed" });
      } catch (error) {
        report.checks.push({ name, status: "failed", error: error.message });
        await page
          .screenshot({ path: NodePath.resolve(out, `${name}.failure.png`) })
          .catch(() => undefined);
      } finally {
        await context.close();
        await saveReport();
      }
    }
    await check("root-goal-and-read-only-leaves", "#/projects/recruiting", async (page) => {
      await page.getByRole("textbox", { name: "目标", exact: true }).fill("审核本次研发岗位简历");
      await page.getByRole("button", { name: "交给根节点", exact: true }).click();
      await page.getByRole("heading", { name: "根节点会话", exact: true }).waitFor();
      NodeAssert.match(page.url(), /\/goals\/goal-/);
      await page.goto(`${origin}/test/visual/index.html#/projects/recruiting/goals/task-1`);
      const leafProgress = page.getByRole("region", { name: "子任务进度（只读）" });
      await leafProgress.waitFor();
      NodeAssert.equal(await leafProgress.locator("textarea,form").count(), 0);
    });
    await check(
      "manual-task-result-and-root-conversation",
      "#/projects/recruiting",
      async (page) => {
        await page
          .getByRole("link", { name: "查看结果", exact: true })
          .and(page.locator('[href="#/projects/recruiting/tasks/task-1?section=results"]'))
          .click();
        NodeAssert.equal(
          new URL(page.url()).hash,
          "#/projects/recruiting/tasks/task-1?section=results",
        );
        await waitForTaskDetail(page);

        const results = page.getByRole("region", { name: "任务结果", exact: true });
        await results.getByRole("button", { name: "打开", exact: true }).click();
        const preview = page.getByRole("dialog", { name: resultFileName, exact: true });
        await preview.getByText(resultText, { exact: false }).waitFor();
        await preview.getByRole("button", { name: "关闭", exact: true }).click();
        const downloadEvent = page.waitForEvent("download");
        await results.getByRole("button", { name: "下载", exact: true }).click();
        const download = await downloadEvent;
        NodeAssert.equal(download.suggestedFilename(), resultFileName);
        NodeAssert.deepEqual(await NodeFSP.readFile(await download.path()), resultFile);

        const conversations = page.locator(".task-conversations");
        await page.locator('.task-step-graph [data-step-id="step-review"]').click();
        await page.getByRole("button", { name: "查看步骤记录", exact: true }).click();
        await conversations.getByText(leafMessage, { exact: true }).waitFor();
        NodeAssert.equal(await conversations.locator("input,textarea,form").count(), 0);
        await conversations
          .getByRole("combobox", { name: "切换会话", exact: true })
          .selectOption({ label: "根节点会话" });
        const composer = conversations.getByRole("form", { name: "根节点消息", exact: true });
        const filePicker = composer.getByRole("button", { name: "选择文件", exact: true });
        const messageInput = composer.getByRole("textbox", { name: "发给根节点", exact: true });
        const send = composer.getByRole("button", { name: "发送给根节点", exact: true });
        await filePicker.focus();
        await page.keyboard.press("Tab");
        NodeAssert.equal(
          await messageInput.evaluate((node) => node === document.activeElement),
          true,
        );
        await messageInput.fill(followUpText);
        await page.keyboard.press("Tab");
        NodeAssert.equal(await send.evaluate((node) => node === document.activeElement), true);
        const responseEvent = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname.endsWith("/tasks/task-1/root-conversation/messages") &&
            response.request().method() === "POST",
        );
        await page.keyboard.press("Enter");
        const response = await responseEvent;
        NodeAssert.equal(response.status(), 202);
        const input = response.request().postDataJSON();
        NodeAssert.ok(input.requestId);
        NodeAssert.deepEqual(input, { requestId: input.requestId, text: followUpText });
        await conversations.getByText(followUpText, { exact: true }).waitFor();
      },
    );
    await check(
      "workflow-edit-focus-and-validation",
      "#/projects/recruiting/workflows/resume/versions/1",
      async (page) => {
        await page.getByRole("button", { name: "编辑流程", exact: true }).click();
        const input = page.getByLabel("任务名称", { exact: false });
        await page.getByRole("button", { name: "保存草稿", exact: true }).waitFor();
        await input.fill("");
        await input.pressSequentially("可持续编辑的流程");
        NodeAssert.equal(await input.inputValue(), "可持续编辑的流程");
        NodeAssert.equal(await input.evaluate((node) => node === document.activeElement), true);
        await input.fill("");
        NodeAssert.equal(
          await page.getByRole("button", { name: "只确认工作流", exact: true }).isDisabled(),
          true,
        );
        await page.getByRole("button", { name: "保存草稿", exact: true }).click();
        await page.getByText("草稿已保存", { exact: false }).waitFor();
      },
    );
    await check("agent-domain-controls-and-focus", "#/", async (page) => {
      const trigger = page.getByRole("button", { name: /^Agent 连接/ });
      await trigger.click();
      const dialog = page.locator(".agent-connections-dialog");
      await dialog.waitFor();
      NodeAssert.equal(
        await dialog.getByRole("button", { name: "设为默认", exact: true }).isDisabled(),
        true,
        "Unavailable Pi cannot become default",
      );
      await dialog
        .locator(".agent-connections-sidebar li")
        .filter({ hasText: "Codex" })
        .getByRole("button")
        .click();
      const toggle = dialog.getByRole("switch", { name: "启用", exact: true });
      await toggle.click();
      await page.getByRole("button", { name: "确认停用", exact: true }).click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('.agent-connections-dialog [role="switch"][aria-label="启用"]')
            ?.getAttribute("aria-checked") === "false",
      );
      await toggle.click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('.agent-connections-dialog [role="switch"][aria-label="启用"]')
            ?.getAttribute("aria-checked") === "true",
      );
      for (let index = 0; index < 35; index++) {
        await page.keyboard.press("Tab");
        NodeAssert.equal(
          await dialog.evaluate((node) => node.contains(document.activeElement)),
          true,
          "Focus escaped the agent dialog",
        );
      }
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      NodeAssert.equal(
        await trigger.evaluate((node) => node === document.activeElement),
        true,
        "Closing the agent dialog must restore trigger focus",
      );
    });
    for (const source of [
      "#/projects/recruiting/tasks/task-1",
      "#/projects/recruiting/workflows/resume/versions/1",
    ]) {
      await check(
        `production-dispatch-background-${source.includes("/tasks/") ? "task" : "editor"}`,
        source,
        async (page) => {
          const editor = source.includes("/workflows/");
          const background = page.locator(
            editor ? ".wb-workflow-editor" : ".workbench-task-detail",
          );
          await background.waitFor();
          const original = await background.elementHandle();
          const trigger = editor
            ? page.getByRole("button", { name: "用此流程派发", exact: true })
            : page.getByRole("link", { name: "用此流程再派一单", exact: true });
          await trigger.focus();
          const opener = await trigger.elementHandle();
          await trigger.click();
          const modal = page.locator(".product-dispatch-modal");
          await modal.waitFor();
          NodeAssert.equal(
            await original.evaluate((node) => node.isConnected),
            true,
            "The invoking view was unmounted",
          );
          NodeAssert.equal(
            new URL(page.url()).hash,
            `#/projects/recruiting/workflows/resume/versions/1/dispatch${editor ? "" : "?fromVersion=1&fromTask=task-1"}`,
          );
          for (let index = 0; index < 12; index++) {
            await page.keyboard.press("Tab");
            NodeAssert.equal(
              await modal.evaluate((node) => node.contains(document.activeElement)),
              true,
              `Tab ${index + 1} left the dispatch dialog`,
            );
          }
          await page.keyboard.press("Escape");
          await modal.waitFor({ state: "detached" });
          NodeAssert.equal(new URL(page.url()).hash, source);
          NodeAssert.equal(
            await original.evaluate((node) => node.isConnected),
            true,
            "The invoking view was unmounted",
          );
          NodeAssert.equal(
            await opener.evaluate((node) => node === document.activeElement),
            true,
            "Focus was not restored to the invoking control",
          );
        },
      );
    }
    await check(
      "dispatch-required-and-idempotent-retry",
      "#/projects/recruiting/workflows/resume/versions/1/dispatch",
      async (page) => {
        const modal = page.locator(".product-dispatch-modal");
        await modal.waitFor();
        const attempts = [];
        const uploads = [];
        await page.route("**/api/workbench/projects/recruiting/materials", async (request) => {
          uploads.push(request.request().postDataBuffer());
          await request.continue();
        });
        await page.route(
          "**/api/workbench/projects/recruiting/workflows/resume/versions/1/dispatch",
          async (request) => {
            attempts.push(request.request().postDataJSON());
            if (attempts.length === 1) await request.abort("failed");
            else await request.fulfill({ json: { taskId: "task-1", runId: "isolated-retry-run" } });
          },
        );
        await modal.getByRole("button", { name: "派发并运行" }).click();
        NodeAssert.equal(attempts.length, 0);
        await modal.getByLabel("岗位 *", { exact: true }).fill("研发工程师");
        await modal.getByLabel("岗位要求 *", { exact: true }).fill("三年以上研发经验");
        await modal.getByLabel("待审核简历 *", { exact: true }).setInputFiles({
          name: "resume.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("isolated fixture resume"),
        });
        await modal.getByRole("button", { name: "派发并运行" }).click();
        await modal.getByRole("button", { name: "重试本次派发" }).waitFor();
        NodeAssert.equal(await modal.getByLabel("岗位 *", { exact: true }).isDisabled(), true);
        await modal.getByRole("button", { name: "重试本次派发" }).click();
        await modal.waitFor({ state: "detached" });
        NodeAssert.equal(attempts.length, 2);
        NodeAssert.ok(attempts[0].requestId);
        NodeAssert.deepEqual(attempts[0], attempts[1]);
        NodeAssert.equal(uploads.length, 1);
        NodeAssert.equal(uploads[0].toString(), "isolated fixture resume");
        NodeAssert.equal(attempts[0].materialIds.length, 1);
        NodeAssert.equal(attempts[0].input.resumes, attempts[0].materialIds[0]);
      },
    );
    await check("empty-team-and-access-denied", "#/", async (page) => {
      await page.route("**/api/workbench/teams", (request) =>
        request.fulfill({ json: { teams: [] } }),
      );
      await page.reload();
      await page.getByRole("heading", { name: "还没有团队" }).waitFor();
      await page.route("**/api/workbench/projects/recruiting", (request) =>
        request.fulfill({
          status: 403,
          json: { error: { message: "当前会话没有执行此操作的权限。" } },
        }),
      );
      await page.goto(`${origin}/test/visual/index.html#/projects/recruiting`);
      await page.getByRole("alert").filter({ hasText: "当前会话没有执行此操作的权限。" }).waitFor();
      NodeAssert.equal(await page.getByRole("button", { name: "交给根节点" }).count(), 0);
    });
    for (const width of [390, 768]) {
      for (const board of boards.filter((entry) =>
        [
          "01-01-team-home",
          "02-01-project-detail",
          "02-02-project-settings",
          "03-01-workflow-editor",
          "04-01-task-detail",
          "01-02-organization",
          "03-02-dispatch",
          "05-03-agent-claude",
        ].includes(entry.id),
      )) {
        await check(
          `${board.id}-${width}`,
          board.route,
          async (page) => {
            if (board.dialog === "organization") {
              await page
                .locator(".product-team-card")
                .first()
                .getByRole("button", { name: "组织架构" })
                .click();
            }
            if (board.dialog === "agents") {
              await page.getByRole("button", { name: /^Agent 连接/ }).click();
              await page
                .locator(".agent-connections-sidebar li")
                .filter({ hasText: "Claude" })
                .getByRole("button")
                .click();
            }
            await page.locator(board.ready).first().waitFor();
            if (board.taskDetail) await waitForTaskDetail(page);
            await page.screenshot({
              path: NodePath.resolve(out, `${board.id}.${width}.png`),
              animations: "disabled",
            });
            NodeAssert.equal(
              await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
              false,
              await page.evaluate(() =>
                Array.from(document.querySelectorAll("main *"))
                  .filter((el) => el.getBoundingClientRect().right > innerWidth + 1)
                  .slice(0, 6)
                  .map((el) => `${el.tagName}.${el.className}`)
                  .join(", "),
              ),
            );
          },
          { width, height: 844 },
        );
      }
    }
    report.httpRequests = httpRequests;
    report.pageErrors = pageErrors;
    const incomplete =
      report.boards.some((board) => board.captureError) ||
      pageErrors.length > 0 ||
      report.checks.some((check) => check.status !== "passed");
    const parity = report.boards.every(
      (board) =>
        board.pngComparison?.changedRatio <= report.thresholds.changedRatio &&
        board.htmlComparison?.changedRatio <= report.thresholds.changedRatio &&
        !board.runtime.overflow &&
        board.runtime.unlabeled.length === 0 &&
        board.measurements.every(
          (entry) => entry.maxDelta !== null && entry.maxDelta <= report.thresholds.geometryPixels,
        ) &&
        board.controlMeasurements.every(
          (entry) => entry.heightDelta <= report.thresholds.geometryPixels,
        ) &&
        board.typographyMeasurements.every(
          (entry) => entry.sizeDelta !== null && entry.sizeDelta <= 0.25 && entry.weightMatches,
        ),
    );
    report.status = incomplete ? "checks-failed" : parity ? "parity-passed" : "differences-found";
    if (incomplete || (!parity && !values["capture-only"])) {
      process.exitCode = 1;
    }
  } catch (error) {
    report.status = "blocked";
    report.error = error.stack;
    process.exitCode = 1;
    console.error(error.message);
  } finally {
    await browser?.close();
    await server?.close();
    await saveReport();
    console.log(`${report.status}: ${NodePath.resolve(out, "report.json")}`);
  }
}
