import type { ActivityItem, AgentTrailStatus, TaskDetailSnapshot } from "./domain";

// Older servers expose attempt-scoped activities without the execution fields.
export interface AttemptEvidence {
  readonly stepId: string;
  readonly attempt: number;
  readonly agentTrail?: AgentTrailStatus;
  readonly activities: readonly ActivityItem[];
  readonly currentAction?: string;
  readonly waitReason?: "tool" | "approval" | "input" | "dependency" | "unknown";
  readonly lastActivityAt?: string;
}

export function stepAttemptEvidence(
  snapshot:
    | (TaskDetailSnapshot & { readonly attemptEvidence?: readonly AttemptEvidence[] })
    | undefined,
  stepId: string,
  attempt: number | undefined,
) {
  const records = new Map<number, AttemptEvidence>();
  if (snapshot) {
    const legacyStatus = snapshot.stepAgentTrail?.[stepId];
    if (legacyStatus && legacyStatus.attempt === attempt) {
      records.set(attempt, { stepId, attempt, agentTrail: legacyStatus.status, activities: [] });
    }
    const legacyActivities = new Map<number, ActivityItem[]>();
    for (const activity of snapshot.activities) {
      if (
        activity.stepId !== stepId ||
        activity.attempt === undefined ||
        (attempt !== undefined && activity.attempt > attempt)
      )
        continue;
      const items = legacyActivities.get(activity.attempt);
      if (items) items.push(activity);
      else legacyActivities.set(activity.attempt, [activity]);
    }
    for (const [number, activities] of legacyActivities) {
      records.set(number, { ...records.get(number), stepId, attempt: number, activities });
    }
    for (const evidence of snapshot.attemptEvidence ?? []) {
      if (evidence.stepId === stepId && (attempt === undefined || evidence.attempt <= attempt)) {
        records.set(evidence.attempt, evidence);
      }
    }
  }
  const current = attempt === undefined ? undefined : records.get(attempt);
  const history = [...records.values()]
    .filter((evidence) => evidence.attempt !== attempt)
    .sort((left, right) => right.attempt - left.attempt);
  return { attempt, current, history };
}
