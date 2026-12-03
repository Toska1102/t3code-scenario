import { vi } from "vite-plus/test";
import { commands } from "vite-plus/test/browser";

import "./rootGoalUploadProtocol";

export async function rootGoalUploadBrowser(reviewMeter = false, downstream = false) {
  const project = await commands.startRootGoalUploadHarness(reviewMeter, downstream);
  const originalFetch = globalThis.fetch;
  const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(
      typeof input === "string" ? new URL(input, window.location.href) : input,
      init,
    );
    if (!new URL(request.url).pathname.startsWith("/api/workbench/"))
      return originalFetch(input, init);
    request.signal.throwIfAborted();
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
    readAgentBytes: () => commands.readRootGoalAgentBytes(),
    readAgentTurns: () => commands.readRootGoalAgentTurns(),
    async [Symbol.asyncDispose]() {
      transport.mockRestore();
      await commands.stopRootGoalUploadHarness();
    },
  };
}
