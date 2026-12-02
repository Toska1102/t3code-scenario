export function currentGoalAttempt<Status extends string>(
  step: { readonly attempt: number; readonly status: Status },
  currentAttempt = step.attempt,
) {
  return currentAttempt > step.attempt
    ? { attempt: currentAttempt, status: "pending" as const }
    : { attempt: step.attempt, status: step.status };
}
