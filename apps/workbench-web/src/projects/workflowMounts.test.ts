import { expect, it, vi } from "vite-plus/test";
import { createWorkbenchFilesClient } from "../files/filesClient.ts";
import { createWorkflowHttpClient } from "../workflows/workflowHttpClient.ts";
import { workbenchFetch } from "../http.ts";
import { workflowMounts } from "./workflowMounts.tsx";

const { createDesktopFilesTestHandler } = await vi.importActual<{
  createDesktopFilesTestHandler(): {
    handler(request: Request): Promise<Response>;
    dispose(): Promise<void>;
  };
}>("../../../server/src/workbench/files/desktopTransport.testUtils.ts");

it("creates an attached workflow through the desktop transport and permits replacing and removing its material", async () => {
  const { handler, dispose } = createDesktopFilesTestHandler();
  const origin = "t3code://app";
  vi.stubGlobal("window", {
    location: { origin },
    desktopBridge: {
      getLocalEnvironmentBootstraps: () => [{ id: "primary", httpBaseUrl: "http://backend.test/" }],
      getLocalEnvironmentBearerToken: async () => "desktop-session",
    },
  });
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    const requestedHeaders = [...request.headers.keys()];
    const preflight = await handler(
      new Request(request.url, {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": request.method,
          "access-control-request-headers": requestedHeaders.join(", "),
        },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(
      preflight.headers
        .get("access-control-allow-methods")
        ?.split(",")
        .map((method) => method.trim()),
    ).toContain(request.method);
    const allowed =
      preflight.headers
        .get("access-control-allow-headers")
        ?.split(",")
        .map((header) => header.trim().toLowerCase()) ?? [];
    for (const header of requestedHeaders) expect(allowed).toContain(header);
    request.headers.set("origin", origin);
    return handler(request);
  });
  try {
    const createWorkflow = workflowMounts(() => {}).createWorkflow!;
    const files = createWorkbenchFilesClient("project");
    const staged = await files.upload({
      localId: "desktop-upload",
      name: "notes.txt",
      status: "ready",
      file: new File(["attached notes"], "notes.txt", { type: "text/plain" }),
    });
    const input = {
      projectId: "project",
      prompt: "Review the attached notes",
      submissionKey: "desktop-workflow",
      materials: [{ id: staged.materialId, fileName: staged.name }],
    };
    const result = await createWorkflow(input);
    if (!result.ok) throw new Error(JSON.stringify(result.problems));
    const client = createWorkflowHttpClient("project", { fetch: workbenchFetch });
    const materials = await files.list();
    expect(materials).toHaveLength(1);
    expect((await client.loadEditor(result.value.id)).draft.materials).toEqual(input.materials);
    expect(await createWorkflow(input)).toEqual(result);
    expect(await files.list()).toHaveLength(1);
    const replacement = await files.upload({
      localId: "replacement",
      name: "replacement.txt",
      status: "ready",
      file: new File(["replacement notes"], "replacement.txt", { type: "text/plain" }),
      previousMaterialId: materials[0]!.materialId,
    });
    expect((await files.list()).map((material) => material.materialId)).toEqual([
      replacement.materialId,
    ]);
    await files.remove(replacement.materialId);
    expect(await files.list()).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    await dispose();
  }
});
