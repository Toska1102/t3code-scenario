import { fetchConnectedEnvironment } from "@t3tools/client-runtime/state/environmentHttpAuth";
import {
  createEnvironmentCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atomRegistry";

const request = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web:workbench:http",
  execute: (input: { path: string; init?: RequestInit }) => fetchConnectedEnvironment(input),
});

export function createHostedWorkbenchTransport(environmentId: EnvironmentId): typeof fetch {
  return async (input, init) => {
    if (typeof input !== "string") throw new Error("Expected an environment-relative path.");
    const result = await runAtomCommand(
      appAtomRegistry,
      request,
      {
        environmentId,
        input: { path: input, ...(init && { init }) },
      },
      { reportFailure: false, ...(init?.signal && { signal: init.signal }) },
    );
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return result.value;
  };
}
