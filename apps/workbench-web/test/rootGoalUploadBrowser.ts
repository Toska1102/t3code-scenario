import { vi } from "vite-plus/test";
import { commands } from "vite-plus/test/browser";

import "./rootGoalUploadProtocol";

export async function rootGoalUploadBrowser(
  reviewMeter = false,
  reviewable = false,
  parkLeaf = false,
) {
  const project = await commands.startRootGoalUploadHarness(reviewMeter, reviewable, parkLeaf);
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(
      typeof input === "string" ? new URL(input, window.location.href) : input,
      init,
    );
    if (!new URL(request.url).pathname.startsWith("/api/workbench/"))
      return originalFetch(input, init);
    request.signal.throwIfAborted();
    requests.push(request.url);
    const response = await commands.requestRootGoalUploadHarness({
      url: request.url,
      method: request.method,
      headers: [...request.headers.entries()],
      body: request.body === null ? null : [...new Uint8Array(await request.arrayBuffer())],
    });
    request.signal.throwIfAborted();
    return new Response(
      [204, 205, 304].includes(response.status) ? null : Uint8Array.from(response.body),
      { status: response.status, headers: response.headers },
    );
  });
  return {
    project,
    requests,
    readAgentBytes: () => commands.readRootGoalAgentBytes(),
    async [Symbol.asyncDispose]() {
      transport.mockRestore();
      await commands.stopRootGoalUploadHarness();
    },
  };
}
