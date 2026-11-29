import { expect, it } from "vite-plus/test";

import { createRootGoalUploadHarness } from "./rootGoalUploadHarness.ts";

it("hands authenticated HTTP uploads to root, leaf, synthesis and continued root agents as immutable bytes", async () => {
  const harness = await createRootGoalUploadHarness();
  try {
    const base = `http://localhost/api/workbench/projects/${harness.project.id}`;
    const request = (path: string, method = "GET", body?: unknown) =>
      harness.handler(
        new Request(`${base}${path}`, {
          method,
          headers: { cookie: harness.cookie, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const upload = async (bytes: string, key: string) => {
      const response = await harness.handler(
        new Request(`${base}/materials`, {
          method: "POST",
          headers: {
            cookie: harness.cookie,
            "content-type": "text/plain",
            "x-workbench-filename": encodeURIComponent("预算.txt"),
            "idempotency-key": key,
          },
          body: bytes,
        }),
      );
      expect(response.status).toBe(201);
      return ((await response.json()) as { material: { materialId: string } }).material.materialId;
    };
    expect(
      (
        await harness.handler(
          new Request(`${base}/goals`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ goal: "Unauthorized", requestId: "unauthorized" }),
          }),
        )
      ).status,
    ).toBe(401);
    const original = await upload("预算：100000\n", "initial-upload");
    const submission = { goal: "核实预算", requestId: "initial-goal", materialIds: [original] };
    const submitted = await request("/goals", "POST", submission);
    expect(submitted.status).toBe(200);
    const { taskId } = (await submitted.json()) as { taskId: string };
    expect(await (await request(`/goals/${taskId}`)).json()).toMatchObject({
      status: "completed",
      result: { text: "Verified team conclusion" },
    });
    expect(await (await request("/goals", "POST", submission)).json()).toEqual({ taskId });
    expect((await request(`/materials/${original}`, "DELETE")).status).toBe(204);
    const clarification = await upload("补充：只计已批准预算\n", "clarification-upload");
    const message = {
      text: "请按补充条件说明",
      requestId: "clarification",
      materialIds: [clarification],
    };
    expect((await request(`/goals/${taskId}/messages`, "POST", message)).status).toBe(200);
    expect((await request(`/goals/${taskId}/messages`, "POST", message)).status).toBe(200);
    const received = await harness.readAgentBytes();
    expect(received.map(({ stage, bytes }) => ({ stage, bytes }))).toEqual([
      { stage: "plan", bytes: ["预算：100000\n"] },
      { stage: "leaf", bytes: ["预算：100000\n"] },
      { stage: "synthesis", bytes: ["预算：100000\n"] },
      { stage: "message", bytes: ["预算：100000\n", "补充：只计已批准预算\n"] },
    ]);
    expect(received[2]!.threadId).toBe(received[0]!.threadId);
    expect(received[3]!.threadId).toBe(received[0]!.threadId);
    expect(received[1]!.threadId).not.toBe(received[0]!.threadId);
  } finally {
    await harness.dispose();
  }
});
