import type { Project } from "../src/projects/productClient";

export interface RootGoalHttpRequest {
  url: string;
  method: string;
  headers: [string, string][];
  body: number[] | null;
}

export interface RootGoalHttpResponse {
  status: number;
  headers: [string, string][];
  body: number[];
}

export interface RootGoalAgentDelivery {
  stage: string;
  bytes: string[];
  threadId: string;
}

/** The context actually dispatched to a step, so a test can prove what it read. */
export interface RootGoalAgentTurn {
  stage: string;
  text: string;
}

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    startRootGoalUploadHarness: (reviewMeter: boolean, downstream?: boolean) => Promise<Project>;
    requestRootGoalUploadHarness: (request: RootGoalHttpRequest) => Promise<RootGoalHttpResponse>;
    readRootGoalAgentBytes: () => Promise<RootGoalAgentDelivery[]>;
    readRootGoalAgentTurns: () => Promise<RootGoalAgentTurn[]>;
    stopRootGoalUploadHarness: () => Promise<void>;
  }
}
