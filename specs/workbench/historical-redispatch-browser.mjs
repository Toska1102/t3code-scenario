import * as NodeAssert from "node:assert/strict";

export async function verifyHistoricalRedispatch({
  page,
  origin,
  base,
  projectId,
  workflowId,
  sourceTaskId,
  materialId,
  expectedBytes,
  marker,
}) {
  const api = page.request;
  const workflow = `${base}/projects/${projectId}/workflows/${workflowId}`;
  const current = await api.get(workflow);
  NodeAssert.equal(current.status(), 200);
  const { draft: confirmed } = await current.json();
  const revision = await api.post(`${workflow}/revisions`, {
    data: { versionNumber: 1, revision: confirmed.revision },
  });
  NodeAssert.equal(revision.status(), 200);
  const draft = await revision.json();
  draft.inputFields.push({
    key: "priority",
    label: "本次优先级",
    kind: "shortText",
    required: true,
    description: "",
  });
  const next = await api.post(`${workflow}/confirm`, { data: { draft } });
  NodeAssert.equal(next.status(), 200);
  NodeAssert.equal((await next.json()).ok, true);
  await page.goto(`${origin}/#/projects/${projectId}/tasks/${sourceTaskId}`);
  await page.getByRole("link", { name: "用此流程再派一单", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const versions = dialog.getByRole("combobox", { name: "已确认版本" });
  NodeAssert.equal(await versions.inputValue(), "1");
  const reference = dialog.getByRole("textbox", { name: /回执编号/ });
  await reference.fill(marker);
  await versions.selectOption("2");
  const sourceFile = dialog.getByRole("checkbox", { name: /historical-evidence\.txt/ });
  NodeAssert.equal(await sourceFile.isChecked(), false);
  const priority = dialog.getByRole("textbox", { name: /本次优先级/ });
  NodeAssert.equal(await priority.inputValue(), "");
  await priority.fill("当天");
  NodeAssert.equal(await reference.inputValue(), marker);
  await sourceFile.check();
  const accepted = page.waitForResponse(
    (reply) =>
      reply.url() === `${workflow}/versions/2/dispatch` && reply.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "派发并运行" }).click();
  const response = await accepted;
  NodeAssert.equal(response.status(), 200);
  const payload = response.request().postDataJSON();
  NodeAssert.deepEqual(payload.reuse, { taskId: sourceTaskId, materialIds: [materialId] });
  NodeAssert.equal(payload.input.reference, marker);
  NodeAssert.equal(payload.input.evidence, materialId);
  NodeAssert.equal(payload.input.priority, "当天");
  const task = await response.json();
  NodeAssert.notEqual(task.taskId, sourceTaskId);
  await page.waitForURL((url) => url.hash.endsWith(`/tasks/${task.taskId}`));
  const bytes = await api.get(
    `${base}/projects/${projectId}/tasks/${task.taskId}/materials/${materialId}/download`,
  );
  NodeAssert.equal(bytes.status(), 200);
  NodeAssert.equal(await bytes.text(), expectedBytes);
  return task.taskId;
}
