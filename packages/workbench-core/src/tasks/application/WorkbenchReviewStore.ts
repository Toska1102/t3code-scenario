import type { WorkbenchStepConsumption, WorkbenchTaskReviewState } from "../workbenchReview.ts";

export interface WorkbenchReviewStore {
  /** Creates the task state or returns null when the taskId already exists. */
  createTask(state: WorkbenchTaskReviewState): WorkbenchTaskReviewState | null;
  getTask(taskId: string): WorkbenchTaskReviewState | undefined;
  /** Recorded reads for one step across attempts, oldest first. */
  getConsumptionHistory(taskId: string, stepId: string): WorkbenchStepConsumption[];
  listTasks(): WorkbenchTaskReviewState[];
  /**
   * Runs `mutate` inside the task's transaction. The state passed in is the current
   * committed state; returning the mutated state commits it with a bumped version.
   * Throwing aborts the transaction and leaves the store untouched.
   */
  mutateTask(
    taskId: string,
    mutate: (state: WorkbenchTaskReviewState) => WorkbenchTaskReviewState,
  ): WorkbenchTaskReviewState;
}
