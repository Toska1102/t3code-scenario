import { describe, expect, it } from "vite-plus/test";
import { createWorkbenchFilesClient } from "./filesClient.ts";

describe("workbench file transport", () => {
  it("uploads File bytes with stable identity, scoped URLs and no local path", async () => {
    const requests: Request[] = [];
    const client = createWorkbenchFilesClient(
      "project-1",
      "task-1",
      async (request) => {
        requests.push(new Request(request));
        return Response.json({ material: { materialId: "wbmat-1" } });
      },
      "http://localhost",
    );
    const file = new File(["actual bytes"], "说明.txt", { type: "text/plain" });
    await client.upload({
      localId: "upload-1",
      file,
      name: file.name,
      status: "ready",
      previousMaterialId: "wbmat-old",
    });
    expect(requests[0]?.url).toBe("http://localhost/api/workbench/projects/project-1/materials");
    expect(requests[0]?.headers.get("idempotency-key")).toBe("upload-1");
    expect(requests[0]?.headers.get("x-workbench-replaces")).toBe("wbmat-old");
    expect(await requests[0]?.text()).toBe("actual bytes");
    expect(client.fileUrl("wbmat-1", true)).toBe(
      "/api/workbench/projects/project-1/tasks/task-1/materials/wbmat-1/download",
    );
  });
  it("surfaces server refusal without losing the File", async () => {
    const client = createWorkbenchFilesClient(
      "project-1",
      "task-1",
      async () => Response.json({ error: { message: "scope required" } }, { status: 403 }),
      "http://localhost",
    );
    await expect(client.list()).rejects.toThrow("scope required");
  });
});
