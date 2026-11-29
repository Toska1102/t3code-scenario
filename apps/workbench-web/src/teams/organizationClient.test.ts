import { expect, it, vi } from "vite-plus/test";

import {
  createOrganizationClient,
  loadOrganizationEditor,
} from "../../features/teams/organization/organizationClient";

const stored = {
  revision: 0,
  team: { name: "HR", description: "" },
  organization: {
    rootNodeId: "root",
    nodes: [
      {
        id: "root",
        name: "HR",
        type: "role" as const,
        responsibility: "",
        assignee: null,
        parentIds: [],
        reviewRules: [],
        prompt: "",
        tools: [],
        tokenLimit: null,
        models: [],
      },
    ],
  },
};

it("loads dialog props and sends saves with same-origin cookies and the loaded revision", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(stored))
    .mockResolvedValueOnce(Response.json({ revision: 1 }));
  const client = createOrganizationClient(fetcher);
  const editor = await loadOrganizationEditor("team/A", client);
  expect(editor).toMatchObject({
    revision: 0,
    team: { id: "team/A", name: "HR" },
    organization: stored.organization,
  });
  expect(fetcher).toHaveBeenNthCalledWith(1, "/api/workbench/teams/team%2FA/organization", {
    credentials: "include",
    cache: "no-store",
  });
  const input = {
    expectedRevision: editor.revision,
    team: stored.team,
    organization: editor.organization,
  };
  expect(await editor.onSave(input)).toEqual({ ok: true, revision: 1 });
  expect(fetcher).toHaveBeenNthCalledWith(2, "/api/workbench/teams/team%2FA/organization", {
    method: "PUT",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
});

it("returns located validation errors and conflicts without overwriting the dialog draft", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(stored))
    .mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: "validation_failed",
            message: "Invalid organization",
            issues: [{ code: "name_required", message: "Name required", nodeId: "root" }],
          },
        },
        { status: 400 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: "revision_conflict",
            message: "Revision changed",
            currentRevision: 2,
            expectedRevision: 0,
          },
        },
        { status: 409 },
      ),
    )
    .mockRejectedValueOnce(new TypeError("Network failed"));
  const editor = await loadOrganizationEditor("team-A", createOrganizationClient(fetcher));
  const input = {
    expectedRevision: 0,
    team: { ...stored.team, name: "Draft" },
    organization: stored.organization,
  };
  expect(await editor.onSave(input)).toEqual({
    ok: false,
    message: "Invalid organization",
    issues: [{ code: "name_required", message: "Name required", nodeId: "root" }],
  });
  expect(await editor.onSave(input)).toEqual({ ok: false, message: "Revision changed" });
  expect(await editor.onSave(input)).toEqual({ ok: false, message: "Network failed" });
  expect(input.team.name).toBe("Draft");
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it("rejects unauthenticated loads and malformed successful server responses", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: "unauthenticated", message: "Sign in required" } },
        { status: 401 },
      ),
    )
    .mockResolvedValueOnce(Response.json({ revision: "untyped" }));
  const client = createOrganizationClient(fetcher);
  await expect(client.get("team-A")).rejects.toMatchObject({
    status: 401,
    code: "unauthenticated",
  });
  await expect(client.get("team-A")).rejects.toThrow();
});
