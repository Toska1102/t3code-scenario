import {
  AUTH_REQUEST_REPLAY_SCOPE_HEADER,
  ORCHESTRATION_PROTOCOL_HEADER,
} from "@t3tools/contracts";

export const browserApiCorsAllowedMethods = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;
export const browserApiCorsAllowedHeaders = [
  "authorization",
  "b3",
  "traceparent",
  "content-type",
  "dpop",
  "x-workbench-filename",
  "idempotency-key",
  "x-workbench-replaces",
  AUTH_REQUEST_REPLAY_SCOPE_HEADER,
  ORCHESTRATION_PROTOCOL_HEADER,
] as const;

export const DESKTOP_RENDERER_ORIGINS = ["t3code://app", "t3code-dev://app"] as const;

/** MCP refuses every browser Origin with 403, so the browser CORS layer must not answer for it. */
export const MCP_HTTP_PATH = "/mcp";
