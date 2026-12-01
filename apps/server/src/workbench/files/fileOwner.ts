export const WORKBENCH_ADMIN_SESSION_SUBJECTS = ["desktop-bootstrap", "one-time-token"] as const;
export const WORKBENCH_ENVIRONMENT_ADMIN = "workbench-environment-admin";

export function workbenchFileOwnerId(subject: string): string {
  return WORKBENCH_ADMIN_SESSION_SUBJECTS.some((category) => category === subject)
    ? WORKBENCH_ENVIRONMENT_ADMIN
    : subject;
}
