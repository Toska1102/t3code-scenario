import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import { test } from "vitest";
import {
  selectHostedWorkbenchEnvironment,
  shouldShowHostedWorkbench,
} from "../apps/web/src/hostedWorkbench.logic.ts";

const read = (path: string) => NodeFS.readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the deployed hosted router mounts Workbench without replacing pairing or settings", () => {
  const root = read("apps/web/src/routes/__root.tsx");
  NodeAssert.match(read("apps/web/vercel.ts"), /@t3tools\/web build/);
  NodeAssert.match(read(".github/workflows/release.yml"), /--filter=@t3tools\/web\.\.\./);
  NodeAssert.match(root, /import\("\.\.\/HostedWorkbench"\)/);
  NodeAssert.match(root, /shouldShowHostedWorkbench\(authGateState.status, pathname\)/);
  NodeAssert.match(root, /<HostedWorkbench\s*\/>/);
  NodeAssert.match(read("apps/web/src/HostedWorkbench.tsx"), /EmbeddedWorkbench/);
  NodeAssert.match(read("apps/web/src/rpc/workbench.ts"), /fetchConnectedEnvironment/);
  const web = JSON.parse(read("apps/web/package.json"));
  NodeAssert.equal(web.dependencies["@t3tools/workbench-web"], "workspace:*");
});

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
