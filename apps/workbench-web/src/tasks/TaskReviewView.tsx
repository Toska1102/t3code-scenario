import { taskDisplayTitle, taskHint } from "./taskIdentity";
import type { WorkbenchReviewRecord, WorkbenchStepConsumption } from "@t3tools/contracts";
import { ReviewBranchDiagram } from "./ReviewBranchDiagram";
import { useCopy } from "../i18n/LanguageProvider";
import { ReviewDecisionForm } from "./ReviewDecisionForm";
import type { ReviewDecision } from "./ReviewDecisionForm";
import type { ReviewActionError } from "./ReviewDecisionForm";
import { ReviewQueue } from "./ReviewQueue";
import type { ReviewQueueEntry } from "./ReviewQueue";
import { statusLabel } from "./workbenchReviewUi.logic";
import type { ReviewDiagramStep } from "./workbenchReviewUi.logic";
import "./workbenchReview.css";

export interface TaskReviewSnapshot {
  taskId: string;
  title: string;
  steps: readonly ReviewDiagramStep[];
  reviews: readonly WorkbenchReviewRecord[];
  /** What each step attempt actually read; absent on tasks recorded before provenance. */
  consumedOutputs?: Readonly<Record<string, WorkbenchStepConsumption>>;
  /** Whether this graph recorded every dispatch from creation, so absence means never ran. */
  consumptionRecording?: boolean;
  queue: readonly ReviewQueueEntry[];
}

/**
 * Ticket 07 surface: parallel join → manual review → return/rework, with the
 * pending queue, the waiting state and the decided state on one task detail view.
 */
export function TaskReviewView(props: {
  snapshot: TaskReviewSnapshot;
  currentUserId: string;
  onDecide: (input: ReviewDecision) => Promise<void>;
  onSelectQueueEntry?: (entry: ReviewQueueEntry) => void;
}) {
  const t = useCopy();
  const { snapshot } = props;
  const done = snapshot.steps.filter(
    (step) => step.status === "succeeded" || step.status === "approved",
  ).length;
  return (
    <main
      className="task-review"
      aria-label={t("任务评审 {title}", "Task review {title}", { title: snapshot.title })}
    >
      <header className="task-review-header">
        <h2 tabIndex={0} {...taskHint(snapshot.taskId)}>
          {taskDisplayTitle(snapshot.title, snapshot.taskId, t("任务", "Task"))}
        </h2>
        <span className="task-review-progress">
          {done} / {snapshot.steps.length} 步完成
        </span>
      </header>
      <div className="task-review-body">
        <div className="task-review-main">
          <ReviewBranchDiagram steps={snapshot.steps} />
          <ReviewDecisionForm
            taskId={snapshot.taskId}
            steps={snapshot.steps}
            reviews={snapshot.reviews}
            consumedOutputs={snapshot.consumedOutputs}
            consumptionRecording={snapshot.consumptionRecording}
            currentUserId={props.currentUserId}
            onDecide={props.onDecide}
          />
        </div>
        <aside className="task-review-side">
          <ReviewQueue entries={snapshot.queue} onSelect={props.onSelectQueueEntry} />
        </aside>
      </div>
      <p className="task-review-legend">
        {snapshot.steps.map((step) => `${step.stepId}：${statusLabel(step.status)}`).join(" · ")}
      </p>
    </main>
  );
}

export type { ReviewActionError };
