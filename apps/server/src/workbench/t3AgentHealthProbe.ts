import type { ServerProvider } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AgentConnectionError } from "../../../../packages/workbench-core/src/agents/application/AgentConnections.ts";
import type { AgentHealthProbe } from "../../../../packages/workbench-core/src/agents/application/AgentInstanceStore.ts";
import type { ConnectionCheckResult } from "../../../../packages/workbench-core/src/agents/domain/AgentAvailability.ts";

const DEFAULT_TIMEOUT_MS = 20_000;

export interface T3AgentHealthProbeDeps {
  /** Re-checks one provider instance through the real provider registry. */
  refresh(instanceId: string): Promise<ServerProvider>;
  /** ISO clock for the checked-at stamp; injectable for tests. */
  nowIso?(): string;
  timeoutMs?: number;
}

const abortAfter = (ms: number) => AbortSignal.timeout(ms);

const rejectOnAbort = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
  });

/**
 * Real health check: the provider registry does the per-CLI work (executable
 * lookup, auth detection, model discovery); this probe re-runs it for the
 * saved instance and maps the fresh snapshot onto the dialog's check result.
 * Draft evaluation is unsupported and rejected without refreshing saved health.
 */
export function createT3AgentHealthProbe(deps: T3AgentHealthProbeDeps): AgentHealthProbe {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const nowIso = deps.nowIso ?? (() => DateTime.formatIso(DateTime.nowUnsafe()));
  return {
    async probe(input) {
      if (input.origin === "draft") throw new AgentConnectionError("draft_probe_unsupported");
      const checkedAt = nowIso();
      const timeout = abortAfter(timeoutMs);
      try {
        const snapshot = await Promise.race([
          deps.refresh(input.instanceId),
          rejectOnAbort(timeout),
        ]);
        if (!snapshot.installed) {
          return {
            checkedAt,
            status: "not_found",
            message: "未找到可执行文件，请先安装对应的 Agent CLI。",
          } satisfies ConnectionCheckResult;
        }
        if (snapshot.auth.status !== "authenticated") {
          return {
            checkedAt,
            status: "unauthenticated",
            message: "需要认证：请在该 Agent 的登录入口完成认证。",
          } satisfies ConnectionCheckResult;
        }
        return {
          checkedAt,
          status: "available",
          message: "已就绪，可以用于新任务。",
          modelsDiscovered: snapshot.models.map((model) => model.slug),
        } satisfies ConnectionCheckResult;
      } catch {
        return {
          checkedAt,
          status: "timeout",
          message: "连接检查超时，请稍后重试。",
        } satisfies ConnectionCheckResult;
      }
    },
  };
}
