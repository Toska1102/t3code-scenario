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

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    startRootGoalUploadHarness: (
      reviewMeter: boolean,
      reviewable?: boolean,
      parkLeaf?: boolean,
    ) => Promise<Project>;
    requestRootGoalUploadHarness: (request: RootGoalHttpRequest) => Promise<RootGoalHttpResponse>;
    readRootGoalAgentBytes: () => Promise<RootGoalAgentDelivery[]>;
    stopRootGoalUploadHarness: () => Promise<void>;
  }
}
