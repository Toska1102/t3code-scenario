import { AUTH_REQUEST_REPLAY_SCOPE_HEADER } from "@t3tools/contracts";
import type { ProductIdentity } from "./productIdentity.ts";

export function workflowReplayIdentity(identity: ProductIdentity) {
  if (!identity.authenticated) return;
  if (identity.requestReplayScope) return ["principal", identity.requestReplayScope];
  if (identity.sessionId) return ["session", identity.sessionId];
}

export function workflowReplayHeaders(scope: string | undefined) {
  return {
    "content-type": "application/json",
    ...(scope === undefined ? {} : { [AUTH_REQUEST_REPLAY_SCOPE_HEADER]: scope }),
  };
}

export function createPendingWorkflowStore<Value>(decode: (value: unknown) => Value) {
  const pending = new Map<string, Value | undefined>();
  return {
    read(key: string, durable = true): Value | undefined {
      if (pending.has(key)) return pending.get(key);
      if (!durable) return;
      try {
        const saved = sessionStorage.getItem(key);
        return saved === null ? undefined : decode(JSON.parse(saved));
      } catch {
        return;
      }
    },
    write(key: string, value: Value | undefined, durable = true) {
      if (!durable) {
        if (value === undefined) pending.delete(key);
        else pending.set(key, value);
        return;
      }
      try {
        if (value === undefined) sessionStorage.removeItem(key);
        else sessionStorage.setItem(key, JSON.stringify(value));
        pending.delete(key);
      } catch {
        // A tombstone also hides an old stored entry if storage becomes unavailable on clear.
        pending.set(key, value);
      }
    },
  };
}
