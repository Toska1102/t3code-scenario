import { AUTH_REQUEST_REPLAY_SCOPE_HEADER } from "@t3tools/contracts";

export function workflowReplayHeaders(scope: string | undefined) {
  return {
    "content-type": "application/json",
    ...(scope === undefined ? {} : { [AUTH_REQUEST_REPLAY_SCOPE_HEADER]: scope }),
  };
}
