import * as NodeAssert from "node:assert/strict";

export async function verifyRootRebinding({
  api,
  page,
  base,
  orgUrl,
  taskUrl,
  taskId,
  database,
  selected,
  model,
}) {
  const catalog = await (await api.get(`${base}/agents`)).json();
  const alternatives = catalog.instances.flatMap((instance) =>
    instance.available && instance.enabled
      ? instance.models
          .filter(
            (entry) =>
              entry.enabled &&
              entry.verified &&
              (instance.instanceId !== selected.instanceId || entry.id !== model.id),
          )
          .map((entry) => ({ instanceId: instance.instanceId, model: entry.id }))
      : [],
  );
  NodeAssert.ok(
    alternatives.length,
    "Rebinding acceptance requires a second verified and enabled model",
  );
  const alternative = alternatives[0];
  const original = await (await api.get(orgUrl)).json();
  const rootId = original.organization.rootNodeId;
  const setOrganization = async (organization) => {
    const { revision } = await (await api.get(orgUrl)).json();
    const response = await api.put(orgUrl, {
      data: { expectedRevision: revision, team: original.team, organization },
    });
    NodeAssert.equal(response.status(), 200);
  };
  const storedTask = () =>
    JSON.parse(
      database.prepare("SELECT snapshot FROM workbench_goals WHERE task_id = ?").get(taskId)
        .snapshot,
    );
  const thread = storedTask().rootThread;
  NodeAssert.ok(thread);
  const turnCount = () =>
    database
      .prepare("SELECT count(*) AS n FROM orchestration_v2_projection_runs WHERE thread_id = ?")
      .get(thread).n;
  const before = turnCount();
  NodeAssert.ok(before > 0);
  await setOrganization({
    ...original.organization,
    nodes: original.organization.nodes.map((node) =>
      node.id === rootId
        ? {
            ...node,
            assignee: { kind: "agent", instanceId: alternative.instanceId },
            models: [alternative.model],
          }
        : node,
    ),
  });
  const modelUrl = `${base}/agents/${encodeURIComponent(selected.instanceId)}/models/${encodeURIComponent(model.id)}`;
  NodeAssert.equal((await api.patch(modelUrl, { data: { enabled: false } })).status(), 200);
  try {
    await page.getByRole("textbox", { name: "发给根节点" }).fill("Plan for 12 hires.");
    await page.getByRole("button", { name: "发送给根节点" }).click();
    await page
      .getByText(/agent could not start|unavailable provider or model/i)
      .first()
      .waitFor();
    const blocked = await (await api.get(taskUrl)).json();
    NodeAssert.equal(blocked.status, "failed");
    NodeAssert.equal(blocked.result, null);
    NodeAssert.equal(storedTask().rootThread, thread);
    NodeAssert.equal(turnCount(), before);
  } finally {
    NodeAssert.equal((await api.patch(modelUrl, { data: { enabled: true } })).status(), 200);
    await setOrganization(original.organization);
  }
  console.log("PASS incompatible root rebind refused before another turn on the original thread");
}
