export function shouldShowHostedWorkbench(status: string, pathname: string) {
  return status === "hosted-static" && pathname === "/";
}

export function selectHostedWorkbenchEnvironment<Entry extends { environmentId: string }>(
  environments: readonly Entry[],
  requestedId: string | null,
) {
  return requestedId === null
    ? (environments[0] ?? null)
    : (environments.find((environment) => environment.environmentId === requestedId) ?? null);
}
