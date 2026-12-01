import type { ServerProvider } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AgentConnectionError } from "../../../../packages/workbench-core/src/agents/application/AgentConnections.ts";
import type { AgentHealthProbe } from "../../../../packages/workbench-core/src/agents/application/AgentInstanceStore.ts";
import type { ConnectionCheckResult } from "../../../../packages/workbench-core/src/agents/domain/AgentAvailability.ts";

const DEFAULT_TIMEOUT_MS = 20_000;

export interface T3AgentHealthProbeDeps {
  /** Re-checks one provider instance through the real provider registry. */
  refresh(instanceId: string, signal: AbortSignal): Promise<ServerProvider>;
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
    async probe(input): Promise<ConnectionCheckResult> {
      if (input.origin === "draft") throw new AgentConnectionError("draft_probe_unsupported");
      const checkedAt = nowIso();
      const timeout = abortAfter(timeoutMs);
      try {
        const snapshot = await Promise.race([
          deps.refresh(input.instanceId, timeout),
          rejectOnAbort(timeout),
        ]);
        const version = snapshot.installedVersion ?? snapshot.version;
        const report = {
          checkedAt: snapshot.checkedAt,
          ...(version ? { version } : {}),
          ...(snapshot.modelDiscoveryCompleted && !snapshot.modelsRetained
            ? {
                modelsDiscovered: snapshot.models
                  .filter((model) => model.reportedByProvider)
                  .map((model) => model.slug),
              }
            : {}),
        };
        if (!snapshot.enabled) {
          return { ...report, status: "unavailable", message: "实例已停用；启用后再检查。" };
        }
        if (!snapshot.installed) {
          return {
            ...report,
            status: "not_found",
            message: "未找到可执行文件，请先安装对应的 Agent CLI。",
          };
        }
        if (snapshot.auth.status === "unauthenticated") {
          return {
            ...report,
            status: "unauthenticated",
            message: "需要认证：请在该 Agent 的登录入口完成认证。",
          };
        }
        if (
          snapshot.auth.status !== "authenticated" ||
          snapshot.status === "error" ||
          snapshot.status === "disabled" ||
          snapshot.availability === "unavailable"
        ) {
          return {
            ...report,
            status: "unavailable",
            message: "无法确认 CLI 或认证状态，请检查已保存配置后重试。",
          };
        }
        return { ...report, status: "available", message: "CLI 和认证已就绪。" };
      } catch {
        return timeout.aborted
          ? { checkedAt, status: "timeout", message: "连接检查超时，请稍后重试。" }
          : { checkedAt, status: "unavailable", message: "提供方连接检查失败，请重试。" };
      }
    },
  };
}
