import * as NodeAssert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  selectHostedWorkbenchEnvironment,
  shouldShowHostedWorkbench,
} from "./hostedWorkbench.logic.ts";

test("only the hosted home changes, leaving pairing, settings, guest and local routes intact", () => {
  NodeAssert.equal(shouldShowHostedWorkbench("hosted-static", "/"), true);
  for (const pathname of [
    "/pair",
    "/welcome",
    "/settings/connections",
    "/settings/appearance",
    "/guest",
    "/connect",
    "/connect-agent",
    "/approve-agent",
    "/threads/remote/thread",
  ]) {
    NodeAssert.equal(shouldShowHostedWorkbench("hosted-static", pathname), false);
  }
  NodeAssert.equal(shouldShowHostedWorkbench("authenticated", "/"), false);
});

test("an unavailable saved selection never silently sends work to another backend", () => {
  const environments = [{ environmentId: "server-one" }, { environmentId: "server-two" }];
  NodeAssert.equal(selectHostedWorkbenchEnvironment(environments, "server-two"), environments[1]);
  NodeAssert.equal(selectHostedWorkbenchEnvironment(environments, "removed-server"), null);
  NodeAssert.equal(selectHostedWorkbenchEnvironment(environments, null), environments[0]);
  NodeAssert.equal(selectHostedWorkbenchEnvironment([], null), null);
});
