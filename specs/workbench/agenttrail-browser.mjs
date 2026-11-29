import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

export async function prepareAgentTrail(state, workspace) {
  const checkout = process.env.WORKBENCH_TEST_AGENTTRAIL_CHECKOUT;
  NodeAssert.ok(checkout, "--agenttrail requires WORKBENCH_TEST_AGENTTRAIL_CHECKOUT");
  const cli = NodePath.resolve(checkout, "bin/agenttrail.mjs");
  const extension = NodePath.resolve(checkout, "integrations/pi/index.js");
  for (const file of [cli, extension]) {
    NodeAssert.ok(
      await NodeFSP.stat(file).then((entry) => entry.isFile(), () => false),
      "The official AgentTrail checkout must contain bin/agenttrail.mjs and integrations/pi/index.js",
    );
  }

  const home = NodePath.join(state, "agenttrail-home");
  const piDir = NodePath.join(home, ".pi", "agent");
  await NodeFSP.mkdir(piDir, { recursive: true, mode: 0o700 });
  // A plan keeps Map in plan mode and avoids Git history and worktree discovery.
  await NodeFSP.writeFile(NodePath.join(workspace, "PLAN.md"), "# AgentTrail acceptance\n", {
    flag: "wx",
  });
  const sourceDir = process.env.WORKBENCH_TEST_PI_SOURCE_DIR;
  if (sourceDir) {
    NodeAssert.ok(
      await NodeFSP.stat(sourceDir).then((entry) => entry.isDirectory(), () => false),
      "WORKBENCH_TEST_PI_SOURCE_DIR must name an existing Pi agent directory",
    );
    for (const name of ["auth.json", "models.json"]) {
      const contents = await NodeFSP.readFile(NodePath.join(sourceDir, name)).catch((error) => {
        if (error.code === "ENOENT") return undefined;
        throw new Error(`Could not read Pi ${name} from the supplied source directory`);
      });
      if (contents !== undefined)
        await NodeFSP.writeFile(NodePath.join(piDir, name), contents, { flag: "wx", mode: 0o600 });
    }
  }
  return { cli, extension, home, piDir };
}

export async function saveAgentTrailPi(api, base, { extension, piDir, port }) {
  const catalog = await api.get(`${base}/agents`);
  NodeAssert.equal(catalog.status(), 200, "Load the workbench Agent connections");
  const pi = (await catalog.json()).instances.find((instance) => instance.provider === "pi");
  NodeAssert.ok(pi, "The workbench Agent catalog must contain Pi");
  const url = `${base}/agents/${encodeURIComponent(pi.instanceId)}`;
  const launch = {
    executable: process.env.WORKBENCH_TEST_PI_EXECUTABLE || "pi",
    args: `--no-approve --extension "${extension.replace(/["\\]/g, "\\$&")}"`,
    configDir: piDir,
  };
  const envVars = [{ name: "AGENTTRAIL_PORT", value: String(port), secret: false }];
  const saved = await api.patch(url, { data: { launch, envVars } });
  NodeAssert.equal(saved.status(), 200, "Save the isolated Pi connection through the workbench API");
  const reloaded = await api.get(`${base}/agents`);
  NodeAssert.equal(reloaded.status(), 200);
  const connection = (await reloaded.json()).instances.find(
    (entry) => entry.instanceId === pi.instanceId,
  );
  NodeAssert.ok(
    connection?.launch.configDir === piDir &&
      connection.launch.args === launch.args &&
      connection.envVars.length === 1 &&
      connection.envVars[0].name === "AGENTTRAIL_PORT" &&
      connection.envVars[0].value === String(port),
    "The saved Pi connection must use the official extension and the isolated Map port",
  );
}

export async function createAgentTrailEvidence(workspace) {
  const filename = "agenttrail-read-evidence.txt";
  const marker = NodeCrypto.randomUUID();
  await NodeFSP.writeFile(NodePath.join(workspace, filename), `${marker}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  return { filename, marker };
}

export async function verifyAgentTrailRead({
  page,
  taskUrl,
  taskId,
  stepId,
  workspace,
  port,
  filename,
}) {
  const endpoint = `http://127.0.0.1:${port}/model`;
  const mapDeadline = Date.now() + 10_000;
  let reads = [];
  do {
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(2_000) });
    NodeAssert.equal(response.status, 200, "Read the live official Map board");
    const model = await response.json();
    reads = model.runs
      .filter((run) => run.agent === "pi" && run.source === "hook" && run.cwd === workspace)
      .flatMap((run) => run.recentTools)
      .filter(
        (tool) =>
          tool.name === "read" &&
          !tool.error &&
          Boolean(tool.callId) &&
          NodePath.basename(tool.detail ?? "") === filename,
      );
    if (reads.length > 0) break;
    await NodeTimersPromises.setTimeout(250);
  } while (Date.now() < mapDeadline);
  NodeAssert.ok(
    reads.length > 0,
    "The official Map board did not observe Pi reading the evidence file",
  );
  const readTimes = new Set(reads.map((tool) => tool.at));

  // Map flushes its live board to disk every 15 seconds, and the T3 adapter reads that file.
  const snapshotDeadline = Date.now() + 45_000;
  let snapshot;
  let event;
  do {
    const response = await page.request.get(taskUrl, { timeout: 5_000 });
    NodeAssert.equal(response.status(), 200, "Read the task snapshot from T3");
    snapshot = await response.json();
    event = snapshot.activities.find(
      (entry) =>
        entry.kind === "agenttrail" &&
        entry.title === "AgentTrail · Read" &&
        entry.actor === "Pi" &&
        entry.stepId === stepId &&
        readTimes.has(Date.parse(entry.time)),
    );
    if (snapshot.status === "done" && snapshot.agentTrail.available && event) break;
    await NodeTimersPromises.setTimeout(500);
  } while (Date.now() < snapshotDeadline);
  NodeAssert.ok(
    snapshot.agentTrail.available && event,
    "T3 did not link Map's Read event to the leaf step",
  );
  NodeAssert.ok(
    snapshot.taskId === taskId && snapshot.status === "done",
    "Expected the completed task snapshot",
  );
  NodeAssert.ok(
    snapshot.graph.steps.some((step) => step.id === stepId && step.status === "done"),
    "The linked event must point to the completed leaf step in the graph",
  );
  NodeAssert.ok(
    snapshot.activities.some(
      (entry) => entry.kind === "step" && entry.actor === "T3" && entry.stepId === stepId,
    ) && snapshot.activities.some(
      (entry) =>
        entry.kind === "step" &&
        entry.actor === "Pi" &&
        entry.stepId === stepId &&
        entry.id.startsWith("native/"),
    ),
    "Expected separate T3 execution and native Pi turn records for the same step",
  );
  NodeAssert.ok(/^agenttrail\/[a-f0-9]{64}$/u.test(event.id), "Expected an opaque external activity ID");

  await page.reload();
  const leaf = page.locator(`.task-step-graph [data-step-id=${JSON.stringify(stepId)}]`);
  await leaf.and(page.locator('[data-selected="false"]')).waitFor();
  await page
    .getByRole("button", { name: "AgentTrail · Read", exact: true })
    .and(page.locator(`[data-activity-id=${JSON.stringify(event.id)}]`))
    .click();
  await leaf.and(page.locator('[data-selected="true"]')).waitFor();
  await page.getByRole("heading", { name: "已聚焦步骤活动", exact: true }).waitFor();
  console.log("PASS formal receipt contains the Pi file read; clicking the linked official Map event focuses its leaf step");
}
