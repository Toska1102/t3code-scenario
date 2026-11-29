import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";

export async function verifyManualDispatch({
  page,
  origin,
  base,
  projectId,
  orgUrl,
  model,
  reviewerId,
}) {
  const workflows = `${base}/projects/${projectId}/workflows`;
  const request = page.request;
  const createConfirmed = async (policy = {}) => {
    const created = await request.post(workflows, {
      data: {
        submissionKey: NodeCrypto.randomUUID(),
        description: "Prepare a receipt for a reference number.",
        materials: [],
      },
    });
    NodeAssert.ok(created.ok(), `Create draft returned ${created.status()}`);
    const { value: draft } = await created.json();
    const version = await request.post(`${workflows}/${draft.id}/confirm`, {
      data: {
        draft: {
          ...draft,
          name: "编号回执",
          deliverable: "编号回执",
          memberIds: reviewerId ? ["root", "reviewer"] : ["root"],
          inputFields: [
            {
              key: "reference",
              label: "回执编号",
              kind: "shortText",
              description: "",
              required: true,
            },
          ],
          steps: [
            {
              id: "receipt",
              title: "生成回执",
              mode: "execution",
              ownerId: "root",
              dependsOn: [],
              position: { x: 0, y: 0 },
              config: {
                prompt: "Return the supplied reference verbatim in a short receipt.",
                inputRefs: [{ kind: "dispatch", fieldKey: "reference" }],
                outputKey: "receipt",
                outputLabel: "编号回执",
                tools: "",
                tokens: Number.MAX_SAFE_INTEGER,
                model,
                ...policy,
              },
            },
            ...(reviewerId
              ? [
                  {
                    id: "audit",
                    title: "核对回执",
                    mode: "humanReview",
                    ownerId: "reviewer",
                    dependsOn: ["receipt"],
                    position: { x: 300, y: 0 },
                    config: {
                      prompt: "核对编号后签收",
                      inputRefs: [{ kind: "step", stepId: "receipt" }],
                      outputKey: "approved",
                      outputLabel: "签收回执",
                      tools: "",
                      tokens: Number.MAX_SAFE_INTEGER,
                      model: "",
                    },
                  },
                ]
              : []),
          ],
        },
      },
    });
    const confirmed = await version.json();
    NodeAssert.ok(
      confirmed.ok,
      `Confirmation failed: ${confirmed.problems?.map((issue) => issue.code).join(",")}`,
    );
    return {
      dispatch: `${workflows}/${draft.id}/versions/1/dispatch`,
      route: `${origin}/#/projects/${projectId}/workflows/${draft.id}/versions/1/dispatch`,
      detail: `${workflows}/${draft.id}/versions/1`,
    };
  };
  const { dispatch, route } = await createConfirmed();
  const taskIds = new Set();
  const runIds = new Set();
  const savedResults = [];
  for (let index = 0; index < 2; index++) {
    const marker = NodeCrypto.randomUUID();
    await page.goto(route);
    await page.getByRole("textbox", { name: /回执编号/ }).fill(marker);
    const accepted = page.waitForResponse(
      (response) => response.url() === dispatch && response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "派发并运行" }).click();
    const response = await accepted;
    const receipt = await response.json();
    NodeAssert.ok(
      response.ok(),
      `Dispatch returned ${response.status()} (${receipt.error?.code ?? "unknown"})`,
    );
    NodeAssert.ok(receipt.taskId && receipt.runId);
    taskIds.add(receipt.taskId);
    runIds.add(receipt.runId);
    await page.waitForURL((url) => url.hash.endsWith(`/tasks/${receipt.taskId}`));
    if (reviewerId) {
      const decision = (label) =>
        Promise.all([
          page.waitForResponse(
            (response) =>
              response.url().endsWith("/reviews/decide") && response.request().method() === "POST",
          ),
          page.getByRole("button", { name: label, exact: true }).click({ timeout: 240_000 }),
        ]).then(([response]) =>
          NodeAssert.ok(response.ok(), `Review returned ${response.status()}`),
        );
      if (index === 0) {
        await page
          .getByLabel("退回原因（必填）")
          .fill("请重新核对输入中的编号。", { timeout: 240_000 });
        await page.getByLabel("返工目标").selectOption("receipt");
        await decision("退回");
        await page.getByRole("region", { name: "评审历史" }).waitFor();
      }
      await decision("通过");
      const review = await (await request.get(`${base}/tasks/${receipt.taskId}/review`)).json();
      const approved = review.task.reviews.find((record) => record.status === "approved");
      NodeAssert.equal(approved?.decidedByActorId, reviewerId);
      NodeAssert.equal(approved?.attempt, index === 0 ? 2 : 1);
    }
    const resultUrl = `${base}/projects/${projectId}/tasks/${receipt.taskId}/result`;
    const deadline = Date.now() + 240_000;
    let result;
    do {
      const fetched = await request.get(resultUrl);
      NodeAssert.ok(fetched.ok(), `Result returned ${fetched.status()}`);
      result = await fetched.json();
      if (result.receipt) break;
      NodeAssert.ok(
        !["failed", "cancelled"].includes(result.taskStatus),
        `Manual task stopped in ${result.taskStatus}`,
      );
      await NodeTimersPromises.setTimeout(1000);
    } while (Date.now() < deadline);
    NodeAssert.ok(result.receipt, `No persisted result (last status ${result.taskStatus})`);
    NodeAssert.ok(JSON.stringify(result.receipt).includes(marker));
    await page.reload();
    NodeAssert.deepEqual((await (await request.get(resultUrl)).json()).receipt, result.receipt);
    savedResults.push({ url: resultUrl, receipt: result.receipt });
  }
  NodeAssert.equal(taskIds.size, 2);
  NodeAssert.equal(runIds.size, 2);
  console.log(
    "PASS first dispatch and redispatch of one confirmed version produced two durable, independent receipts",
  );
  const defaults = await (await request.get(orgUrl)).json();
  NodeAssert.ok(
    defaults.organization.nodes.every((node) => node.tools === null && node.tokenLimit === null),
  );
  const saveOrganization = async (organization) => {
    const current = await (await request.get(orgUrl)).json();
    const saved = await request.put(orgUrl, {
      data: { team: current.team, expectedRevision: current.revision, organization },
    });
    NodeAssert.equal(saved.status(), 200);
    NodeAssert.deepEqual((await (await request.get(orgUrl)).json()).organization, organization);
  };
  for (const { constraint, policy } of [
    { constraint: { tools: [] }, policy: { tools: "无工具" } },
    { constraint: { tools: ["read"] }, policy: { tools: "read" } },
    { constraint: { tokenLimit: 8000 }, policy: { tokens: 4000 } },
  ]) {
    let pinned;
    try {
      await saveOrganization({
        ...defaults.organization,
        nodes: defaults.organization.nodes.map((node) =>
          node.id === "root" ? { ...node, ...constraint } : node,
        ),
      });
      pinned = await createConfirmed(policy);
    } finally {
      await saveOrganization(defaults.organization);
    }
    const before = await (await request.get(pinned.detail)).json();
    await page.goto(pinned.route);
    await page
      .getByRole("textbox", { name: /回执编号/ })
      .fill("must refuse without a provider turn");
    const refused = page.waitForResponse(
      (response) => response.url() === pinned.dispatch && response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "派发并运行" }).click();
    const response = await refused;
    const body = await response.json();
    NodeAssert.equal(response.status(), 422);
    NodeAssert.match(body.error.message, /enforce|token|tool/i);
    NodeAssert.ok(!body.taskId && !body.runId);
    await page
      .getByRole("alert")
      .filter({ hasText: /enforce|token|tool/i })
      .waitFor();
    NodeAssert.deepEqual(await (await request.get(pinned.detail)).json(), before);
  }
  for (const saved of savedResults)
    NodeAssert.deepEqual((await (await request.get(saved.url)).json()).receipt, saved.receipt);
  console.log(
    "PASS pinned no-tools, nonempty allowlist and token cap refuse after current organization opts into defaults; saved results and versions stay unchanged",
  );
}
