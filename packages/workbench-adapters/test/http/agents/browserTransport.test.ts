import { describe, expect, it, vi } from "vitest";
import { AgentConnections } from "../../../../workbench-core/src/agents/application/AgentConnections.ts";
import { fakeProbe, inMemoryStore } from "../../../../workbench-core/test/agents/fixtures.ts";
import {
  createAgentConnectionRoutes,
  createAgentConnectionsGateway,
  handleAgentConnectionRequest,
} from "../../../src/http/agents/AgentConnectionRoutes.ts";
import { createBrowserAgentConnectionsTransport } from "../../../src/http/agents/browserTransport.ts";

function createGateway() {
  const service = new AgentConnections({ store: inMemoryStore(), probe: fakeProbe() });
  const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const transport = createBrowserAgentConnectionsTransport({
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      const request = handleAgentConnectionRequest(createAgentConnectionRoutes(service), {
        method: String(init?.method ?? "GET"),
        path: String(input).replace(/^\/api/, ""),
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      });
      const response = await request;
      return new Response(JSON.stringify(response.body), {
        status: response.status,
        headers: { "content-type": "application/json" },
      }) as unknown as Response;
    }) as typeof fetch,
  });
  return { calls, gateway: createAgentConnectionsGateway(transport) };
}

describe("browser agent connections transport", () => {
  it("sends same-origin JSON fetches under /api and parses responses", async () => {
    const { calls, gateway } = createGateway();

    const snapshot = await gateway.getSnapshot();
    expect(snapshot.totalCount).toBe(3);
    expect(calls[0]).toMatchObject({ input: "/api/workbench/agents" });
    expect(calls[0].init).toMatchObject({ method: "GET", credentials: "same-origin" });
    expect(calls[0].init?.body).toBeUndefined();

    const impact = await gateway.setInstanceEnabled("codex-local", false);
    expect(impact.impact.blocksNewDispatch).toBe(true);
    expect(calls[1]).toMatchObject({
      input: "/api/workbench/agents/codex-local/enabled",
      init: expect.objectContaining({ method: "POST" }),
    });
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({ enabled: false });
  });

  it("encodes path segments and relays server error contracts", async () => {
    const { gateway } = createGateway();

    await expect(gateway.setDefaultInstance("pi local")).rejects.toMatchObject({
      code: "instance_not_found",
    });
    await expect(gateway.addCustomModel("claude-local", "has space")).rejects.toMatchObject({
      code: "invalid_model_id",
      field: "modelId",
    });
    await expect(gateway.checkConnection("nope/1")).rejects.toMatchObject({
      code: "instance_not_found",
    });
  });

  it("treats a non-JSON error body as invalid_request instead of crashing", async () => {
    const transport = createBrowserAgentConnectionsTransport({
      fetch: vi.fn(async () => new Response("<html>boom</html>", { status: 502 })),
    });
    const gateway = createAgentConnectionsGateway(transport);
    await expect(gateway.getSnapshot()).rejects.toMatchObject({ code: "invalid_request" });
  });
});
