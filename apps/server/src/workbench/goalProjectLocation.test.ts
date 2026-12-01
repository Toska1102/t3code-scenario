import { describe, expect, it } from "vite-plus/test";
import { goalProjectLocation } from "./goalProjectLocation.ts";

describe("goal project location", () => {
  it("gives projects without a configured folder distinct private T3 workspaces", () => {
    const first = goalProjectLocation("/private/state", "../one", null);
    expect(first.workspaceRoot).toMatch(/^\/private\/state\/workbench-projects\/[a-f0-9]{64}$/);
    expect(first.createWorkspaceRootIfMissing).toBe(true);
    expect(goalProjectLocation("/private/state", "../one", null)).toEqual(first);
    expect(goalProjectLocation("/private/state", "two", null)).not.toEqual(first);
  });

  it("uses an explicitly configured folder without creating a missing user directory", () => {
    expect(goalProjectLocation("/private/state", "one", "/work/recruiting")).toEqual({
      workspaceRoot: "/work/recruiting",
      createWorkspaceRootIfMissing: false,
    });
  });
});
