import type { WorkbenchTaskReviewState } from "./workbenchReview.ts";
import type { WorkbenchReviewStore } from "./application/WorkbenchReviewStore.ts";

export type {
  WorkbenchReviewRecord,
  WorkbenchStepStatus,
  WorkbenchTaskReviewState,
} from "./workbenchReview.ts";

const clone = <T>(value: T): T => structuredClone(value);

export function createWorkbenchReviewMemoryStore(): WorkbenchReviewStore {
  const tasks = new Map<string, WorkbenchTaskReviewState>();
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
    listTasks() {
      return [...tasks.values()].map((state) => clone(state));
    },
    mutateTask(taskId, mutate) {
      const current = tasks.get(taskId);
      if (!current) throw new Error(`Task not found: ${taskId}`);
      // Single-threaded synchronous mutation is the transaction; the caller's throw
      // aborts before any write lands.
      const next = mutate(clone(current));
      if (JSON.stringify(next) === JSON.stringify(current)) return clone(current);
      next.version = current.version + 1;
      tasks.set(taskId, clone(next));
      return clone(next);
    },
  };
}
