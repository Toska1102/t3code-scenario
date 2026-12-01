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
  agentTrail,
  story46,
}) {
  const workflows = `${base}/projects/${projectId}/workflows`;
  const request = page.request;
  const historical = !agentTrail && process.env.WORKBENCH_TEST_VERSION_REUSE === "1";
  const workspace = process.env.WORKBENCH_TEST_MANUAL_WORKSPACE;
  const trail = agentTrail ? await import("./agenttrail-browser.mjs") : null;
  const evidence = trail ? await trail.createAgentTrailEvidence(workspace) : null;
  const ownerId = evidence ? "recruiting" : "root";
  const stepId = "receipt";
  const expectedBytes = "Historical input evidence.\n原始凭据\n";
  const createWorkflow = async (policy = {}, attach = false, first = false) => {
    const materials = [];
    if (attach && first) {
      const fileName = "draft-evidence.txt";
      const staged = await request.post(`${base}/projects/${projectId}/materials`, {
        headers: {
          "content-type": "text/plain",
          "x-workbench-filename": fileName,
          "idempotency-key": NodeCrypto.randomUUID(),
        },
        data: Buffer.from("Evidence attached to the workflow draft."),
      });
      NodeAssert.ok(staged.ok());
      materials.push({ id: (await staged.json()).material.materialId, fileName });
    }
    const created = await request.post(workflows, {
      data: {
        submissionKey: NodeCrypto.randomUUID(),
        description: "Prepare a receipt for a reference number.",
        materials,
      },
    });
    NodeAssert.ok(created.ok(), `Create draft returned ${created.status()}`);
    const { value: draft } = await created.json();
    const save = first ? request.put.bind(request) : request.post.bind(request);
    const version = await save(`${workflows}/${draft.id}${first ? "" : "/confirm"}`, {
      data: {
        draft: {
          ...draft,
          name: "编号回执",
          deliverable: "编号回执",
          memberIds: reviewerId ? [ownerId, "reviewer"] : [ownerId],
          inputFields: [
            {
              key: "reference",
              label: "回执编号",
              kind: "shortText",
              description: "",
              required: true,
            },
            ...(attach
              ? [
                  {
                    key: "evidence",
                    label: "原始凭据",
                    kind: "file",
                    required: false,
                    description: "",
                  },
                ]
              : []),
          ],
          steps: [
            {
              id: stepId,
              title: "生成回执",
              mode: "execution",
              ownerId,
              dependsOn: [],
              position: { x: 0, y: 0 },
              config: {
                prompt: evidence
                  ? `Call Pi's read tool on ${evidence.filename} in the working directory. Set the structured output text to the file's single line verbatim without the trailing newline, and set files to []. Use t3_submit_output to submit the result. The form reference {reference} is only a label.`
                  : 'The receipt number is {reference}. Set the output text to exactly "Receipt {reference}" and the files array to []. The attachment is archival evidence.',
                inputRefs: [{ kind: "dispatch", fieldKey: "reference" }],
                outputKey: "receipt",
                outputLabel: "编号回执",
                producesDeliverable: true,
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
    const saved = await version.json();
    NodeAssert.ok(
      saved.ok,
      `Workflow setup failed: ${saved.problems?.map((issue) => issue.code).join(",")}`,
    );
    return {
      workflowId: draft.id,
      editor: `${origin}/#/projects/${projectId}/workflows/${draft.id}/versions/draft`,
      firstDispatch: `${workflows}/${draft.id}/first-dispatch`,
      dispatch: `${workflows}/${draft.id}/versions/1/dispatch`,
      route: `${origin}/#/projects/${projectId}/workflows/${draft.id}/versions/1/dispatch`,
      detail: `${workflows}/${draft.id}/versions/1`,
    };
  };
  const { dispatch, editor, firstDispatch, route, workflowId, detail } = await createWorkflow(
    {},
    historical,
    true,
  );
  let sourceMaterial;
  const taskIds = new Set();
  const runIds = new Set();
  const savedResults = [];
  async function waitForResult(resultUrl) {
    const deadline = Date.now() + 240_000;
    let result;
    do {
      const fetched = await request.get(resultUrl);
      NodeAssert.ok(fetched.ok(), `Result returned ${fetched.status()}`);
      result = await fetched.json();
      if (hasResult(result)) return result;
      NodeAssert.ok(
        !["failed", "cancelled"].includes(result.taskStatus),
        `Manual task stopped in ${result.taskStatus}`,
      );
      await NodeTimersPromises.setTimeout(1000);
    } while (Date.now() < deadline);
    NodeAssert.fail(`No persisted result (last status ${result.taskStatus})`);
  }
  function hasResult(result) {
    if (story46) return result.taskStatus === "completed" && result.receipt?.state === "saved";
    return result.receipt && (!evidence || result.receipt.state === "saved");
  }
  for (let index = 0; index < 2; index++) {
    const marker = evidence ? "AgentTrail workspace read" : NodeCrypto.randomUUID();
    if (index === 0) {
      await page.goto(editor);
      const continueFirst = page.getByRole("button", { name: "继续首次派发", exact: true });
      await continueFirst.click();
      await page.getByRole("heading", { name: "确认版本预览 · v1", exact: true }).waitFor();
      NodeAssert.equal((await request.get(detail)).status(), 404);
      await page.getByRole("dialog").getByRole("button", { name: "取消", exact: true }).click();
      await page.waitForURL((url) => url.hash.endsWith("/versions/draft"));
      NodeAssert.equal((await request.get(detail)).status(), 404);
      await continueFirst.click();
      const preview = await (await request.get(firstDispatch)).json();
      const refused = await request.post(firstDispatch, {
        data: {
          draftRevision: preview.draftRevision,
          requestId: NodeCrypto.randomUUID(),
          input: {},
        },
      });
      NodeAssert.equal(refused.status(), 422);
      NodeAssert.equal((await request.get(detail)).status(), 404);
      if (historical)
        NodeAssert.equal(
          await page.getByRole("checkbox", { name: "draft-evidence.txt" }).isChecked(),
          true,
        );
    } else {
      await page.goto(route);
    }
    await page.getByRole("textbox", { name: /回执编号/ }).fill(marker);
    if (historical && index === 0) {
      await page
        .getByRole("dialog")
        .locator('input[type="file"]')
        .first()
        .setInputFiles({
          name: "historical-evidence.txt",
          mimeType: "text/plain",
          buffer: Buffer.from(expectedBytes),
        });
    }
    const accepted = page.waitForResponse(
      (response) =>
        response.url() === (index === 0 ? firstDispatch : dispatch) &&
        response.request().method() === "POST",
    );
    await page
      .getByRole("button", { name: index === 0 ? "确认并派发" : "派发并运行", exact: true })
      .click();
    const response = await accepted;
    const receipt = await response.json();
    NodeAssert.ok(
      response.ok(),
      `Dispatch returned ${response.status()} (${receipt.error?.code ?? "unknown"})`,
    );
    NodeAssert.ok(receipt.taskId && receipt.runId);
    if (index === 0) {
      const payload = response.request().postDataJSON();
      const replay = await request.post(firstDispatch, { data: payload });
      NodeAssert.ok(replay.ok());
      NodeAssert.deepEqual(await replay.json(), receipt);
      const versions = await (await request.get(`${workflows}/${workflowId}/versions`)).json();
      NodeAssert.deepEqual(
        versions.map((entry) => entry.versionNumber),
        [1],
      );
      if (historical) {
        sourceMaterial = payload.input.evidence;
        NodeAssert.ok(sourceMaterial && payload.materialIds.includes(sourceMaterial));
        NodeAssert.equal(new Set(payload.materialIds).size, 2);
      }
      console.log(
        "PASS opening, cancelling and refusing a draft left it unconfirmed; replay recovered one task and version",
      );
    }
    taskIds.add(receipt.taskId);
    runIds.add(receipt.runId);
    await page.waitForURL((url) => url.hash.endsWith(`/tasks/${receipt.taskId}`));
    if (reviewerId) {
      const decision = async (actorPage, label) => {
        const button = actorPage.getByRole("button", { name: label, exact: true });
        await button.click({ trial: true, timeout: 240_000 });
        const [response] = await Promise.all([
          actorPage.waitForResponse(
            (response) =>
              response.url().endsWith("/reviews/decide") && response.request().method() === "POST",
          ),
          button.click(),
        ]);
        NodeAssert.ok(response.ok(), `Review returned ${response.status()}`);
      };
      if (index === 0) {
        const pairing = await request.post(`${origin}/api/auth/pairing-token`, {
          data: { label: "评审代办验收" },
        });
        NodeAssert.equal(pairing.status(), 200);
        const deputyContext = await page.context().browser().newContext();
        try {
          const deputy = await deputyContext.newPage();
          const paired = await deputy.request.post(`${origin}/api/auth/browser-session`, {
            data: { credential: (await pairing.json()).credential },
          });
          NodeAssert.equal(paired.status(), 200);
          const scopedPeople = await deputy.request.get(`${orgUrl}/people`);
          NodeAssert.ok(scopedPeople.ok());
          const deputyId = (await scopedPeople.json()).people.find(
            (person) => person.name === "我",
          )?.id;
          NodeAssert.ok(deputyId && deputyId !== reviewerId);
          await deputy.goto(page.url());
          await deputy.getByRole("combobox", { name: "Language", exact: true }).selectOption("zh");
          await deputy
            .getByLabel("退回原因（必填）")
            .fill("请重新核对输入中的编号。", { timeout: 240_000 });
          await deputy.getByLabel("返工目标").selectOption("receipt");
          await decision(deputy, "退回");
          const history = await (
            await request.get(`${base}/tasks/${receipt.taskId}/review`)
          ).json();
          const returned = history.task.reviews.find((entry) => entry.status === "returned");
          NodeAssert.equal(returned?.assignedReviewerId, reviewerId);
          NodeAssert.equal(returned?.decidedByActorId, deputyId);
          NodeAssert.equal(returned?.attempt, 1);
          console.log(
            "PASS a separately paired deputy returned the assigned review under their own identity",
          );
        } finally {
          await deputyContext.close();
        }
        await page.getByRole("region", { name: "评审历史" }).waitFor();
      }
      await decision(page, "通过");
      const review = await (await request.get(`${base}/tasks/${receipt.taskId}/review`)).json();
      const approved = review.task.reviews.find((record) => record.status === "approved");
      NodeAssert.equal(approved?.decidedByActorId, reviewerId);
      NodeAssert.equal(approved?.attempt, index === 0 ? 2 : 1);
    }
    const taskUrl = `${base}/projects/${projectId}/tasks/${receipt.taskId}`;
    const resultUrl = `${taskUrl}/result`;
    const result = await waitForResult(resultUrl);
    if (story46) {
      const expectedText = `Receipt ${marker}`;
      const saved = result.receipt;
      NodeAssert.equal(result.readError, undefined);
      NodeAssert.equal(saved.text, expectedText);
      NodeAssert.equal(saved.taskId, receipt.taskId);
      NodeAssert.equal(saved.projectId, projectId);
      NodeAssert.equal(saved.attemptId, receipt.runId);
      NodeAssert.ok(saved.savedAt);
      NodeAssert.deepEqual(saved.files, []);
      const version = await request.get(`${taskUrl}/workflow-version`);
      NodeAssert.equal(version.status(), 200);
      const [step] = (await version.json()).steps;
      NodeAssert.equal(step.id, stepId);
      NodeAssert.equal(step.agentInstanceId, "pi");
      NodeAssert.equal(step.model, model, "First dispatch must pin the exact custom model ID");
      const taskReply = await request.get(taskUrl);
      NodeAssert.equal(taskReply.status(), 200);
      const task = await taskReply.json();
      NodeAssert.ok(
        task.activities.some(
          (entry) =>
            entry.id.startsWith("native/") &&
            entry.actor === "Pi" &&
            entry.stepId === stepId &&
            entry.title === "提供方回合 · 已完成",
        ),
        "The receipt step must have a completed native Pi turn",
      );
      const { verifyPiResultModel } = await import("./custom-model-browser.mjs");
      await verifyPiResultModel(story46.piDir, model, expectedText);
      await page.reload();
      await page
        .getByRole("region", { name: "任务结果", exact: true })
        .getByRole("heading", { name: expectedText, exact: true })
        .waitFor();
      NodeAssert.deepEqual((await (await request.get(resultUrl)).json()).receipt, saved);
      console.log(
        `PASS story 46 first dispatch produced a saved receipt from the exact Pi model ${model}`,
      );
      return;
    }
    if (evidence) {
      const saved = result.receipt;
      NodeAssert.ok(
        saved.taskId === receipt.taskId &&
          saved.projectId === projectId &&
          saved.attemptId === receipt.runId &&
          saved.text === evidence.marker &&
          saved.savedAt &&
          saved.files.length === 0,
        "The formal receipt must contain the exact line read from the workspace file",
      );
      await trail.verifyAgentTrailRead({
        page,
        taskUrl,
        taskId: receipt.taskId,
        stepId,
        workspace,
        port: agentTrail.port,
      });
      return;
    }
    NodeAssert.ok(JSON.stringify(result.receipt).includes(marker));
    await page.reload();
    NodeAssert.deepEqual((await (await request.get(resultUrl)).json()).receipt, result.receipt);
    if (index === 0) {
      const rootUrl = `${base}/projects/${projectId}/tasks/${receipt.taskId}/root-conversation`;
      const replyMarker = `root-${NodeCrypto.randomUUID()}`;
      const openRoot = () => page.getByLabel("切换会话").selectOption({ label: "根节点会话" });
      await openRoot();
      await page
        .getByRole("textbox", { name: "发给根节点" })
        .fill(`Reply with exactly ${replyMarker}`);
      const posted = page.waitForResponse(
        (response) =>
          response.url() === `${rootUrl}/messages` && response.request().method() === "POST",
      );
      await page.getByRole("button", { name: "发送给根节点" }).click();
      NodeAssert.equal((await posted).status(), 202);
      const reply = page
        .getByRole("list", { name: "根节点与用户对话历史" })
        .getByText(replyMarker, { exact: true });
      await reply.waitFor({ timeout: 240_000 });
      await page.reload();
      await openRoot();
      await reply.waitFor();
      const transcript = await (await request.get(rootUrl)).json();
      NodeAssert.equal(
        transcript.conversation.filter(
          (message) => message.role === "assistant" && message.text === replyMarker,
        ).length,
        1,
      );
      console.log("PASS manual task root follow-up persisted one real reply across reload");
    }
    savedResults.push({ url: resultUrl, receipt: result.receipt });
  }
  NodeAssert.equal(taskIds.size, 2);
  NodeAssert.equal(runIds.size, 2);
  console.log(
    "PASS first dispatch and redispatch of one confirmed version produced two durable, independent receipts",
  );
  if (historical) {
    const { verifyHistoricalRedispatch } = await import("./historical-redispatch-browser.mjs");
    const marker = NodeCrypto.randomUUID();
    const taskId = await verifyHistoricalRedispatch({
      page,
      origin,
      base,
      projectId,
      workflowId,
      sourceTaskId: [...taskIds][0],
      materialId: sourceMaterial,
      expectedBytes,
      marker,
    });
    if (reviewerId)
      await page.getByRole("button", { name: "通过", exact: true }).click({ timeout: 240_000 });
    const result = await waitForResult(`${base}/projects/${projectId}/tasks/${taskId}/result`);
    NodeAssert.ok(JSON.stringify(result.receipt).includes(marker));
    console.log(
      "PASS historical task switched to its second confirmed version, required new input and explicitly reused the original file bytes",
    );
  }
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
      pinned = await createWorkflow(policy);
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
