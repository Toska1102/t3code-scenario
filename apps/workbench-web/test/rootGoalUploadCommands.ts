import * as NodeURL from "node:url";
import type { BrowserCommandContext } from "vite-plus/test/node";

import type { Project } from "../src/projects/productClient";
import type {
  RootGoalAgentDelivery,
  RootGoalAgentTurn,
  RootGoalHttpRequest,
} from "./rootGoalUploadProtocol";

interface Harness {
  project: Project;
  cookie: string;
  handler: (request: Request) => Promise<Response>;
  readAgentBytes: () => Promise<RootGoalAgentDelivery[]>;
  readAgentTurns: () => Promise<RootGoalAgentTurn[]>;
  dispose: () => Promise<void>;
}

const harnesses = new Map<string, Harness>();

function harnessFor(context: BrowserCommandContext) {
  const harness = harnesses.get(context.sessionId);
  if (!harness) throw new Error("Start the root goal upload harness first.");
  return harness;
}

export const rootGoalUploadCommands = {
  async startRootGoalUploadHarness(
    context: BrowserCommandContext,
    reviewMeter: boolean,
    downstream = false,
  ) {
    if (harnesses.has(context.sessionId)) throw new Error("Root goal harness already started.");
    // Run the server harness in Node so the browser suite does not transform its backend graph.
    const moduleUrl = NodeURL.pathToFileURL(
      `${context.project.config.root}/../server/src/workbench/testUtils/rootGoalUploadHarness.ts`,
    );
    const {
      createRootGoalUploadHarness,
    }: {
      createRootGoalUploadHarness: (reviewMeter: boolean, downstream: boolean) => Promise<Harness>;
    } = await import(moduleUrl.href);
    const harness = await createRootGoalUploadHarness(reviewMeter, downstream);
    harnesses.set(context.sessionId, harness);
    return harness.project;
  },
  async requestRootGoalUploadHarness(context: BrowserCommandContext, input: RootGoalHttpRequest) {
    const harness = harnessFor(context);
    if (!new URL(input.url).pathname.startsWith("/api/workbench/"))
      throw new Error("Only Workbench HTTP requests belong to this fixture.");
    const headers = new Headers(input.headers);
    headers.set("cookie", harness.cookie);
    const response = await harness.handler(
      new Request(input.url, {
        method: input.method,
        headers,
        ...(input.body === null ? {} : { body: Uint8Array.from(input.body) }),
      }),
    );
    return {
      status: response.status,
      headers: [...response.headers.entries()],
      body: [...new Uint8Array(await response.arrayBuffer())],
    };
  },
  async readRootGoalAgentBytes(context: BrowserCommandContext) {
    return harnessFor(context).readAgentBytes();
  },
  async readRootGoalAgentTurns(context: BrowserCommandContext) {
    return harnessFor(context).readAgentTurns();
  },
  async stopRootGoalUploadHarness(context: BrowserCommandContext) {
    const harness = harnesses.get(context.sessionId);
    harnesses.delete(context.sessionId);
    await harness?.dispose();
  },
};
