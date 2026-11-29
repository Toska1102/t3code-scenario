import type { AgentConnectionsTransport } from "./AgentConnectionRoutes.ts";

export interface BrowserAgentConnectionsTransportOptions {
  /** Injectable fetch for tests; defaults to the global one. */
  fetch?: typeof fetch;
  /**
   * Path prefix the server mounts the routes under. Dev is single-origin, so
   * the default hits the same origin through the Vite/server "/api" mount.
   */
  basePath?: string;
}

/**
 * Real client transport for the Agent connection dialog: JSON over fetch,
 * same-origin credentials, no-store. Server error bodies pass through so the
 * gateway can rethrow them as AgentConnectionError.
 */
export function createBrowserAgentConnectionsTransport(
  options: BrowserAgentConnectionsTransportOptions = {},
): AgentConnectionsTransport {
  const doFetch = options.fetch ?? fetch;
  const basePath = options.basePath ?? "/api";
  return async (request) => {
    const response = await doFetch(`${basePath}${request.path}`, {
      method: request.method,
      cache: "no-store",
      credentials: "same-origin",
      ...(request.body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(request.body),
          }),
    });
    const text = await response.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { error: { code: "invalid_request" } };
    }
    return { status: response.status, body };
  };
}
