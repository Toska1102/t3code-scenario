import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import {
  selectHostedWorkbenchEnvironment,
  shouldShowHostedWorkbench,
} from "../apps/web/src/hostedWorkbench.logic.ts";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the deployed hosted router mounts Workbench without replacing pairing or settings", () => {
  const root = read("apps/web/src/routes/__root.tsx");
  assert.match(read("apps/web/vercel.ts"), /@t3tools\/web build/);
  assert.match(read(".github/workflows/release.yml"), /--filter=@t3tools\/web\.\.\./);
  assert.match(root, /import\("\.\.\/HostedWorkbench"\)/);
  assert.match(root, /shouldShowHostedWorkbench\(authGateState.status, pathname\)/);
  assert.match(root, /<HostedWorkbench\s*\/>/);
  assert.match(read("apps/web/src/HostedWorkbench.tsx"), /EmbeddedWorkbench/);
  assert.match(read("apps/web/src/rpc/workbench.ts"), /fetchConnectedEnvironment/);
  const web = JSON.parse(read("apps/web/package.json"));
  assert.equal(web.dependencies["@t3tools/workbench-web"], "workspace:*");
});

test("only the hosted home changes, leaving pairing, settings, guest and local routes intact", () => {
  assert.equal(shouldShowHostedWorkbench("hosted-static", "/"), true);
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
    assert.equal(shouldShowHostedWorkbench("hosted-static", pathname), false);
  }
  assert.equal(shouldShowHostedWorkbench("authenticated", "/"), false);
});

test("an unavailable saved selection never silently sends work to another backend", () => {
  const environments = [{ environmentId: "server-one" }, { environmentId: "server-two" }];
  assert.equal(selectHostedWorkbenchEnvironment(environments, "server-two"), environments[1]);
  assert.equal(selectHostedWorkbenchEnvironment(environments, "removed-server"), null);
  assert.equal(selectHostedWorkbenchEnvironment(environments, null), environments[0]);
  assert.equal(selectHostedWorkbenchEnvironment([], null), null);
});
