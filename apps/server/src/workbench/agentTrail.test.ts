import { it } from "@effect/vitest";
// @effect-diagnostics nodeBuiltinImport:off - Exercise native filesystem metadata and the upstream board digest.
import * as DateTime from "effect/DateTime";
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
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
    matchKey: NodeCrypto.createHash("sha256")
      .update(JSON.stringify([threadId, resumePath, sessionId]))
      .digest("hex"),
  },
  callId,
  itemId: `provider-item/${callId}`,
  startedAt: at,
  completedAt: at + 500,
};

async function withFixture(run: (input: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const home = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-agenttrail-fixture-")),
  );
  try {
    await run(await fixture(home));
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true });
  }
}

async function fixture(home: string) {
  const projectRoot = NodePath.join(home, "project");
  const workspace = NodePath.join(home, "worktree");
  const storage = NodePath.join(home, ".agenttrail");
  await Promise.all([
    NodeFSP.mkdir(projectRoot),
    NodeFSP.mkdir(workspace),
    NodeFSP.mkdir(storage, { mode: 0o700 }),
  ]);
  const boardFile = (root: string) =>
    NodePath.join(
      storage,
      `${NodeCrypto.createHash("sha1").update(root).digest("hex").slice(0, 12)}.json`,
    );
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
    NodeFSP.writeFile(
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
    NodeAssert.equal(reply.status, "linked");
    NodeAssert.deepEqual(
      reply.activities.map(({ id, ...event }) => {
        NodeAssert.match(id, /^agenttrail\/[a-f0-9]{64}$/u);
        return event;
      }),
      [
        {
          kind: "agenttrail",
          title: "AgentTrail · Command failed",
          time: DateTime.formatIso(DateTime.makeUnsafe(at + 500)),
          actor: "Pi",
          stepId: "draft",
        },
      ],
    );
    NodeAssert.doesNotMatch(JSON.stringify(reply), /fixture-native|synthetic-private|pi-session/u);
    for (const [actor, source] of [
      ["codex", "codex-log"],
      ["claude", "hook+claude-log"],
    ] as const) {
      await save(projectRoot, { ...session, agent: actor, provider: actor, source });
      NodeAssert.equal(
        (await read([{ ...piCall, session: { actor, id: sessionId } }])).status,
        "linked",
      );
    }
  });
});

it("fails closed for missing boards, wrong scope, conflicting evidence, and stale tool events", async () => {
  await withFixture(async ({ projectRoot, workspace, boardFile, session, save, read }) => {
    NodeAssert.equal((await read()).status, "not_connected");
    await save(projectRoot, session, workspace);
    NodeAssert.equal((await read()).status, "not_connected");
    await NodeFSP.rm(boardFile(projectRoot));
    await save(workspace);
    await NodeFSP.symlink(boardFile(workspace), boardFile(projectRoot));
    NodeAssert.equal((await read()).status, "linked");
    await NodeFSP.rm(boardFile(workspace));
    NodeAssert.equal((await read()).status, "not_connected");
    await NodeFSP.rm(boardFile(projectRoot));
    await save(projectRoot, { ...session, cwd: projectRoot });
    NodeAssert.equal((await read()).status, "unlinked");
    await save(projectRoot, { ...session, place: projectRoot });
    NodeAssert.equal((await read()).status, "unlinked");
    await save(projectRoot);
    NodeAssert.equal(
      (await read([{ ...piCall, startedAt: at + 10_000, completedAt: at + 11_000 }])).status,
      "unlinked",
    );
    NodeAssert.equal((await read([piCall, piCall])).status, "unlinked");
    await save(workspace);
    NodeAssert.equal((await read()).status, "unlinked");
  });
});
