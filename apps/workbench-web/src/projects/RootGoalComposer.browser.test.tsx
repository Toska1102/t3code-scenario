import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { RootGoalComposer } from "./RootGoalComposer";

const project = { id: "upload-project", name: "材料项目", teamId: "team", workDirectory: null };

it("uploads selected file bytes and restores the same goal submission after a lost receipt", async () => {
  sessionStorage.clear();
  const uploads: { bytes: string; filename: string | null; key: string | null }[] = [];
  const submissions: Record<string, unknown>[] = [];
  using fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input).endsWith("/materials")) {
      const headers = new Headers(init?.headers);
      uploads.push({
        bytes: await new Response(init?.body).text(),
        filename: headers.get("x-workbench-filename"),
        key: headers.get("idempotency-key"),
      });
      return Response.json({ material: { materialId: "wbmat-budget" } });
    }
    submissions.push(JSON.parse(String(init?.body)));
    return Response.json({ error: { message: "回执丢失" } }, { status: 503 });
  });
  {
    await using screen = await render(<RootGoalComposer project={project} />);
    await userEvent.fill(screen.getByRole("textbox", { name: "目标", exact: true }), "核实预算");
    await userEvent.upload(
      screen.getByLabelText("目标附件"),
      new File(["预算：100000\n"], "预算.txt", { type: "text/plain" }),
    );
    await expect.element(screen.getByText("已附上", { exact: true })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "交给根节点" }));
    await expect.element(screen.getByRole("alert")).toHaveTextContent("回执丢失");
  }
  await using screen = await render(<RootGoalComposer project={project} />);
  await expect.element(screen.getByText("预算.txt", { exact: true })).toBeVisible();
  await expect.element(screen.getByLabelText("目标附件")).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "重试原提交" }));
  await expect.element(screen.getByRole("alert")).toHaveTextContent("回执丢失");
  expect(uploads).toEqual([
    {
      bytes: "预算：100000\n",
      filename: encodeURIComponent("预算.txt"),
      key: expect.any(String),
    },
  ]);
  expect(submissions).toHaveLength(2);
  expect(submissions[0]).toEqual({
    goal: "核实预算",
    requestId: expect.any(String),
    materialIds: ["wbmat-budget"],
  });
  expect(submissions[1]).toEqual(submissions[0]);
  sessionStorage.clear();
});
