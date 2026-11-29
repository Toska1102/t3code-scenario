import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export async function verifyCustomModel(
  page,
  base,
  { executable, modelId, defaultModelId, modelsFile, piDir },
) {
  const api = page.request;
  const catalog = `${base}/agents`;
  const readPi = async () => {
    const response = await api.get(catalog);
    NodeAssert.equal(response.status(), 200, "Load Workbench Agent connections");
    const pi = (await response.json()).instances.find((instance) => instance.instanceId === "pi");
    NodeAssert.ok(pi, "The isolated Workbench catalog must contain Pi");
    return pi;
  };
  const assertModel = async (expected) => {
    const matches = (await readPi()).models.filter((model) => model.id === modelId);
    NodeAssert.equal(matches.length, 1, `Expected one Workbench entry for ${modelId}`);
    const { source, verified, enabled, favorite } = matches[0];
    NodeAssert.deepEqual(
      { source, verified, enabled, favorite },
      { source: "custom", ...expected },
    );
    return matches[0].label;
  };
  const pi = await readPi();
  const piUrl = `${catalog}/${pi.instanceId}`;
  const savePi = async (args) => {
    const saved = await api.patch(piUrl, {
      data: { launch: { executable, args, configDir: piDir }, envVars: [] },
    });
    NodeAssert.equal(saved.status(), 200, "Save the isolated Pi connection through Workbench");
  };
  await savePi("--no-approve");
  NodeAssert.ok(
    !(await readPi()).models.some((model) => model.id === modelId),
    `${modelId} must be absent before registration. Use a Pi models.json provider name unique to this test.`,
  );

  const dialog = page.getByRole("dialog", { name: "Agent 连接", exact: true });
  const openPi = async () => {
    await page
      .locator(".product-nav")
      .getByRole("button", { name: /^Agent 连接/ })
      .click();
    await dialog
      .getByRole("navigation", { name: "本机 Agent", exact: true })
      .getByRole("button")
      .filter({ has: page.getByText(pi.displayName, { exact: true }) })
      .click();
  };
  const modelRow = (label) =>
    dialog.getByRole("row").filter({ has: page.getByRole("cell", { name: label, exact: true }) });
  const toggle = (label, checked) =>
    modelRow(label).getByRole("switch", { name: `启用 ${label}`, exact: true, checked });
  await openPi();
  const addModel = async (id, expectedStatus) => {
    const url = `${piUrl}/models`;
    await dialog.getByRole("textbox", { name: "添加自定义模型 ID", exact: true }).fill(id);
    const reply = page.waitForResponse(
      (response) => response.url() === url && response.request().method() === "POST",
    );
    await dialog.getByRole("button", { name: "添加模型", exact: true }).click();
    const response = await reply;
    NodeAssert.equal(response.status(), expectedStatus, `Register model ${JSON.stringify(id)}`);
    return response.json();
  };
  await addModel(modelId, 200);
  NodeAssert.equal(
    await assertModel({ verified: false, enabled: false, favorite: false }),
    modelId,
  );
  await modelRow(modelId).getByRole("cell", { name: "自定义", exact: true }).waitFor();
  NodeAssert.ok(
    await toggle(modelId, false).isDisabled(),
    "An unverified custom model cannot be enabled",
  );
  NodeAssert.equal((await addModel(modelId, 422)).error.code, "duplicate_model_id");
  NodeAssert.equal((await addModel("invalid model ID", 422)).error.code, "invalid_model_id");

  // Make the target visible to discovery only after Workbench has saved its custom entry.
  const configPath = NodePath.join(piDir, "models.json");
  await NodeFSP.writeFile(configPath, await NodeFSP.readFile(modelsFile), {
    flag: "wx",
    mode: 0o600,
  });
  const separator = defaultModelId.indexOf("/");
  const quote = (value) => `"${value.replace(/["\\]/g, "\\$&")}"`;
  await savePi(
    `--no-approve --provider ${quote(defaultModelId.slice(0, separator))} --model ${quote(defaultModelId.slice(separator + 1))}`,
  );
  if (!pi.enabled) {
    const enabled = await api.post(`${piUrl}/enabled`, { data: { enabled: true } });
    NodeAssert.equal(enabled.status(), 200, "Enable the isolated Pi instance");
  }
  const check = page.waitForResponse(
    (response) => response.url() === `${piUrl}/check` && response.request().method() === "POST",
  );
  await modelRow(modelId).getByRole("button", { name: "验证模型", exact: true }).click();
  const checked = await check;
  NodeAssert.equal(checked.status(), 200, "Check the saved Pi connection");
  const inventory = await checked.json();
  NodeAssert.equal(inventory.evaluatedOrigin, "saved");
  NodeAssert.equal(
    inventory.status,
    "available",
    `Live Pi connection check returned ${inventory.status}`,
  );
  NodeAssert.ok(
    inventory.modelsDiscovered?.includes(defaultModelId),
    `Pi did not report the distinct configured default ${defaultModelId}`,
  );
  NodeAssert.ok(
    inventory.modelsDiscovered.includes(modelId),
    `Pi did not report the exact model ${modelId}. Check the supplied model configuration and access.`,
  );
  const label = await assertModel({ verified: true, enabled: false, favorite: false });
  await dialog.getByText(`提供方已报告模型 ${modelId}。`, { exact: true }).waitFor();
  await modelRow(label).getByRole("cell", { name: "自定义", exact: true }).waitFor();
  await modelRow(label)
    .getByRole("button", { name: `收藏 ${label}`, exact: true })
    .click();
  await modelRow(label)
    .getByRole("button", { name: `取消收藏 ${label}`, pressed: true })
    .waitFor();
  await toggle(label, false).click();
  await toggle(label, true).waitFor();
  await toggle(label, true).click();
  await toggle(label, false).waitFor();
  await toggle(label, false).click();
  await toggle(label, true).waitFor();
  await page.reload();
  await openPi();
  await modelRow(label).getByRole("cell", { name: "自定义", exact: true }).waitFor();
  await toggle(label, true).waitFor();
  await modelRow(label)
    .getByRole("button", { name: `取消收藏 ${label}`, pressed: true })
    .waitFor();
  await assertModel({ verified: true, enabled: true, favorite: true });
  const selected = await readPi();
  NodeAssert.ok(selected.available, "The isolated Pi instance must be available for dispatch");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  console.log(
    `PASS Pi reported ${modelId} and Workbench retained the enabled custom entry across reload`,
  );
  return { selected, model: { id: modelId } };
}

export async function verifyPiResultModel(piDir, modelId, expectedText) {
  const sessions = NodePath.join(piDir, "sessions");
  const files = await NodeFSP.readdir(sessions, { recursive: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const submittedBy = new Set();
  for (const file of files.filter((entry) => entry.endsWith(".jsonl"))) {
    const contents = await NodeFSP.readFile(NodePath.join(sessions, file), "utf8");
    for (const line of contents.trimEnd().split("\n")) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      const message = entry.type === "message" ? entry.message : undefined;
      if (message?.role !== "assistant" || message.stopReason !== "toolUse") continue;
      for (const part of message.content) {
        if (part.type !== "toolCall" || !part.name.endsWith("__t3_submit_output")) continue;
        try {
          if (JSON.parse(part.arguments.json)?.text === expectedText)
            submittedBy.add(`${message.provider}/${message.model}`);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
      }
    }
  }
  NodeAssert.deepEqual(
    [...submittedBy],
    [modelId],
    "Only the exact custom model may have submitted the matching receipt in Pi's session",
  );
}
