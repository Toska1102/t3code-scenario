import { it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off - Exercise native filesystem metadata and the upstream board digest.
import * as DateTime from "effect/DateTime";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAgentTrail, type AgentTrailCall } from "./agentTrail.ts";

const at = Date.parse("2025-02-01T00:00:00.000Z");
const sessionId = "fixture-native-session";
const callId = "fixture-native-call";
const privateDetail = "synthetic-private-detail";
const threadId = "fixture-app-thread";
const resumePath = "/example/private/pi-session.jsonl";
const piCall: AgentTrailCall = {
  session: {
    actor: "pi",
    threadId,
    resumePath,
    matchKey: createHash("sha256")
      .update(JSON.stringify([threadId, resumePath, sessionId]))
      .digest("hex"),
  },
  callId,
  itemId: `provider-item/${callId}`,
  startedAt: at,
  completedAt: at + 500,
};

async function withFixture(run: (input: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "t3-agenttrail-fixture-")));
  try {
    await run(await fixture(home));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function fixture(home: string) {
  const projectRoot = join(home, "project");
  const workspace = join(home, "worktree");
  const storage = join(home, ".agenttrail");
  await Promise.all([mkdir(projectRoot), mkdir(workspace), mkdir(storage, { mode: 0o700 })]);
  const boardFile = (root: string) =>
    join(storage, `${createHash("sha1").update(root).digest("hex").slice(0, 12)}.json`);
  const session = {
    id: sessionId,
    agent: "pi",
    provider: "pi",
    source: "hook",
    cwd: workspace,
    startedAt: at - 1000,
    lastEventAt: at + 500,
    todos: [{ content: privateDetail, status: "in_progress" }],
    currentTool: null,
    recentTools: [
      { name: "read", callId: "different-call", detail: privateDetail, at: at + 400, ms: 20 },
      { name: "bash", callId, detail: privateDetail, at: at + 500, ms: 500, error: true },
    ],
    componentId: null,
    ended: true,
  };
  const save = (root: string, value: unknown = session, repoPath = root) =>
    writeFile(
      boardFile(root),
      JSON.stringify({ repoPath, port: 5330, runs: { [sessionId]: value } }),
      { mode: 0o600 },
    );
  return {
    projectRoot,
    workspace,
    session,
    boardFile,
    save,
    read: (calls: readonly AgentTrailCall[] = [piCall]) =>
      readAgentTrail({ home, projectRoot, workspace, stepId: "draft", calls }),
  };
}

it("links official hook, Claude log and Codex log records by owned session, call and worktree", async () => {
  await withFixture(async ({ projectRoot, session, save, read }) => {
    await save(projectRoot);
    const reply = await read();
    assert.equal(reply.status, "linked");
    assert.deepEqual(
      reply.activities.map(({ id, ...event }) => {
        assert.match(id, /^agenttrail\/[a-f0-9]{64}$/u);
        return event;
      }),
      [{
        kind: "agenttrail",
        title: "AgentTrail · Command failed",
        time: DateTime.formatIso(DateTime.makeUnsafe(at + 500)),
        actor: "Pi",
        stepId: "draft",
      }],
    );
    assert.doesNotMatch(JSON.stringify(reply), /fixture-native|synthetic-private|pi-session/u);
    for (const [actor, source] of [
      ["codex", "codex-log"],
      ["claude", "hook+claude-log"],
    ] as const) {
      await save(projectRoot, { ...session, agent: actor, provider: actor, source });
      assert.equal((await read([{ ...piCall, session: { actor, id: sessionId } }])).status, "linked");
    }
  });
});

it("fails closed for missing boards, wrong scope, conflicting evidence, and stale tool events", async () => {
  await withFixture(async ({ projectRoot, workspace, boardFile, session, save, read }) => {
    assert.equal((await read()).status, "not_connected");
    await save(projectRoot, session, workspace);
    assert.equal((await read()).status, "not_connected");
    await rm(boardFile(projectRoot));
    await save(workspace);
    await symlink(boardFile(workspace), boardFile(projectRoot));
    assert.equal((await read()).status, "linked");
    await rm(boardFile(workspace));
    assert.equal((await read()).status, "not_connected");
    await rm(boardFile(projectRoot));
    await save(projectRoot, { ...session, cwd: projectRoot });
    assert.equal((await read()).status, "unlinked");
    await save(projectRoot, { ...session, place: projectRoot });
    assert.equal((await read()).status, "unlinked");
    await save(projectRoot);
    assert.equal(
      (await read([{ ...piCall, startedAt: at + 10_000, completedAt: at + 11_000 }])).status,
      "unlinked",
    );
    assert.equal((await read([piCall, piCall])).status, "unlinked");
    await save(workspace);
    assert.equal((await read()).status, "unlinked");
  });
});
