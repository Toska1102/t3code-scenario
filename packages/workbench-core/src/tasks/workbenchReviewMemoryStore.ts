import type { WorkbenchStepConsumption, WorkbenchTaskReviewState } from "./workbenchReview.ts";
import type { WorkbenchReviewStore } from "./application/WorkbenchReviewStore.ts";

export type {
  WorkbenchReviewRecord,
  WorkbenchStepStatus,
  WorkbenchTaskReviewState,
} from "./workbenchReview.ts";

const clone = <T>(value: T): T => structuredClone(value);

export function createWorkbenchReviewMemoryStore(): WorkbenchReviewStore {
  const tasks = new Map<string, WorkbenchTaskReviewState>();
  // Superseded provenance is history, like a superseded approval, so it is kept per attempt.
  const consumedHistory = new Map<string, Map<string, WorkbenchStepConsumption[]>>();
  return {
    createTask(state) {
      if (tasks.has(state.task.taskId)) return null;
      const created = clone(state);
      tasks.set(state.task.taskId, created);
      return clone(created);
    },
    getTask(taskId) {
      const state = tasks.get(taskId);
      return state ? clone(state) : undefined;
    },
    getConsumptionHistory(taskId, stepId) {
      return clone(consumedHistory.get(taskId)?.get(stepId) ?? []);
    },
    listTasks() {
      return [...tasks.values()].map((state) => clone(state));
    },
    mutateTask(taskId, mutate) {
      const current = tasks.get(taskId);
      if (!current) throw new Error(`Task not found: ${taskId}`);
      const before = clone(current.consumedOutputs ?? {});
      // Single-threaded synchronous mutation is the transaction; the caller's throw
      // aborts before any write lands.
      const next = mutate(clone(current));
      if (JSON.stringify(next) === JSON.stringify(current)) return clone(current);
      next.version = current.version + 1;
      for (const [stepId, record] of Object.entries(next.consumedOutputs ?? {})) {
        if (JSON.stringify(before[stepId]) === JSON.stringify(record)) continue;
        const byStep = consumedHistory.get(taskId) ?? new Map();
        consumedHistory.set(taskId, byStep);
        const entries = (byStep.get(stepId) ?? []).filter(
          (known: WorkbenchStepConsumption) => known.attempt !== record.attempt,
        );
        byStep.set(
          stepId,
          [...entries, clone(record)].sort((a, b) => a.attempt - b.attempt),
        );
      }
      tasks.set(taskId, clone(next));
      return clone(next);
    },
  };
}
