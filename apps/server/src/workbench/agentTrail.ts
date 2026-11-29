// @effect-diagnostics nodeBuiltinImport:off - AgentTrail keys its state with SHA-1; guarded opens need a file descriptor.
import * as DateTime from "effect/DateTime";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { TaskDetailSnapshot } from "@t3tools/contracts";

const MAX_STATE_BYTES = 8n * 1024n * 1024n;
const HOOK_LAG_MS = 2_000;
const activityKey = NodeCrypto.randomBytes(32);
const actors = { pi: "Pi", codex: "Codex", claude: "Claude Code" } as const;

export type AgentTrailSession =
  | {
      readonly actor: "pi";
      readonly matchKey: string;
      readonly threadId: string;
      readonly resumePath: string;
    }
  | { readonly actor: "codex" | "claude"; readonly id: string };

export interface AgentTrailCall {
  readonly session: AgentTrailSession;
  readonly callId: string;
  readonly itemId: string;
  readonly startedAt: number;
  readonly completedAt: number | null;
}

export type AgentTrailRead = {
  readonly status: "linked" | "unlinked" | "not_connected";
  readonly activities: TaskDetailSnapshot["activities"];
};

const unlinked = { status: "unlinked", activities: [] } as const;
const disconnected = { status: "not_connected", activities: [] } as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

async function canonicalDirectory(directory: string) {
  if (!NodePath.isAbsolute(directory)) return undefined;
  try {
    const canonical = await NodeFSP.realpath(directory);
    return (await NodeFSP.stat(canonical)).isDirectory() ? canonical : undefined;
  } catch {
    return undefined;
  }
}

async function readBoard(file: string) {
  try {
    const before = await NodeFSP.lstat(file, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || (await NodeFSP.realpath(file)) !== file)
      return undefined;
    const handle = await NodeFSP.open(
      file,
      NodeFS.constants.O_RDONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0) |
        (NodeFS.constants.O_NONBLOCK ?? 0),
    );
    try {
      const info = await handle.stat({ bigint: true });
      if (
        !info.isFile() ||
        info.dev !== before.dev ||
        info.ino !== before.ino ||
        info.nlink !== 1n ||
        info.size === 0n ||
        info.size > MAX_STATE_BYTES ||
        (process.getuid !== undefined &&
          (info.uid !== BigInt(process.getuid()) || (info.mode & 0o077n) !== 0n))
      )
        return undefined;
      const bytes = Buffer.alloc(Number(info.size));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      const after = await handle.stat({ bigint: true });
      const current = await NodeFSP.lstat(file, { bigint: true });
      if (
        !current.isFile() ||
        current.dev !== info.dev ||
        current.ino !== info.ino ||
        (await NodeFSP.realpath(file)) !== file ||
        bytesRead !== bytes.length ||
        info.mtimeNs !== after.mtimeNs ||
        info.ctimeNs !== after.ctimeNs ||
        info.size !== after.size
      )
        return undefined;
      const value: unknown = JSON.parse(bytes.toString("utf8"));
      const board = record(value);
      const repoPath = board?.repoPath;
      const runs = record(board?.runs);
      return typeof repoPath === "string" && runs ? { repoPath, runs } : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

function safeTitle(name: unknown, state: "started" | "finished" | "failed") {
  switch (name) {
    case "Read":
    case "read":
      return `AgentTrail · ${state === "started" ? "Started reading" : state === "failed" ? "Read failed" : "Read"}`;
    case "Edit":
    case "edit":
    case "Write":
    case "write":
    case "MultiEdit":
    case "apply_patch":
      return `AgentTrail · ${state === "started" ? "Started editing" : state === "failed" ? "Edit failed" : "Edited"}`;
    case "Search":
    case "WebSearch":
    case "Grep":
    case "Glob":
    case "grep":
    case "find":
      return `AgentTrail · ${state === "started" ? "Started searching" : state === "failed" ? "Search failed" : "Searched"}`;
    case "Bash":
    case "bash":
    case "Shell":
      return `AgentTrail · ${state === "started" ? "Started command" : state === "failed" ? "Command failed" : "Ran command"}`;
    default:
      return `AgentTrail · ${state === "started" ? "Started tool" : state === "failed" ? "Tool failed" : "Ran tool"}`;
  }
}

function expectedSource(actor: AgentTrailSession["actor"], source: unknown) {
  switch (actor) {
    case "pi":
      return source === "hook";
    case "codex":
      return source === "codex-log";
    case "claude":
      return source === "hook" || source === "claude-log" || source === "hook+claude-log";
  }
}

export async function readAgentTrail(input: {
  readonly home: string;
  readonly projectRoot: string;
  readonly workspace: string;
  readonly stepId: string;
  readonly calls: readonly AgentTrailCall[];
}): Promise<AgentTrailRead> {
  const [home, root, cwd] = await Promise.all([
    canonicalDirectory(input.home),
    canonicalDirectory(input.projectRoot),
    canonicalDirectory(input.workspace),
  ]);
  if (!root || !cwd || input.calls.length === 0) return unlinked;
  if (!home) return disconnected;
  const dir = NodePath.join(home, ".agenttrail");
  if ((await canonicalDirectory(dir)) !== dir) return disconnected;

  // Map hashes its launch root, before realpath, and persists runs by native session ID.
  const boardRoots = new Set([
    root,
    cwd,
    NodePath.resolve(input.projectRoot),
    NodePath.resolve(input.workspace),
  ]);
  const boards = (
    await Promise.all(
      [...boardRoots].map(async (boardRoot) => {
        const key = NodeCrypto.createHash("sha1").update(boardRoot).digest("hex").slice(0, 12);
        const board = await readBoard(NodePath.join(dir, `${key}.json`));
        return board?.repoPath === boardRoot ? board : undefined;
      }),
    )
  ).filter((board) => board !== undefined);
  if (boards.length === 0) return disconnected;

  const activities: TaskDetailSnapshot["activities"][number][] = [];
  const callCounts = new Map<string, number>();
  const callKey = ({ session, callId }: AgentTrailCall) =>
    JSON.stringify([session.actor, session.actor === "pi" ? session.matchKey : session.id, callId]);
  for (const call of input.calls) {
    const key = callKey(call);
    callCounts.set(key, (callCounts.get(key) ?? 0) + 1);
  }
  const sessionTools = new Map<
    string,
    | {
        readonly recent: readonly (Record<string, unknown> | undefined)[];
        readonly current: Record<string, unknown> | undefined;
      }
    | undefined
  >();
  const now = DateTime.toEpochMillis(DateTime.nowUnsafe());
  for (const call of input.calls) {
    if (callCounts.get(callKey(call)) !== 1) continue;
    const { session } = call;
    const key = JSON.stringify(session);
    if (!sessionTools.has(key)) {
      const matches = boards.flatMap((board) => {
        const ids =
          session.actor === "pi"
            ? Object.keys(board.runs).filter(
                (id) =>
                  NodeCrypto.createHash("sha256")
                    .update(JSON.stringify([session.threadId, session.resumePath, id]))
                    .digest("hex") === session.matchKey,
              )
            : [session.id];
        return ids.flatMap((id) => {
          const run = Object.hasOwn(board.runs, id) ? record(board.runs[id]) : undefined;
          return run?.id === id ? [run] : [];
        });
      });
      // Separate boards can observe the same session but relay timestamps need not agree.
      const run = matches.length === 1 ? matches[0] : undefined;
      const owned =
        run?.agent === session.actor &&
        run.provider === session.actor &&
        expectedSource(session.actor, run.source) &&
        typeof run.cwd === "string" &&
        (await canonicalDirectory(run.cwd)) === cwd &&
        (run.place === undefined ||
          (typeof run.place === "string" && (await canonicalDirectory(run.place)) === cwd));
      sessionTools.set(
        key,
        owned && run
          ? {
              recent: Array.isArray(run.recentTools) ? run.recentTools.slice(0, 8).map(record) : [],
              current: record(run.currentTool),
            }
          : undefined,
      );
    }
    const tools = sessionTools.get(key);
    if (!tools) continue;
    const { recent, current } = tools;
    const finished = recent.filter((tool) => tool?.callId === call.callId);
    if (finished.length > 1 || (finished.length === 1 && current?.callId === call.callId)) continue;
    const tool = finished[0] ?? (current?.callId === call.callId ? current : undefined);
    if (!tool) continue;
    const at = tool.at;
    if (
      typeof at !== "number" ||
      !Number.isSafeInteger(at) ||
      at < call.startedAt - HOOK_LAG_MS ||
      at > Math.min(call.completedAt ?? now, now) + HOOK_LAG_MS ||
      (call.completedAt !== null && call.completedAt < call.startedAt)
    )
      continue;
    const id = NodeCrypto.createHmac("sha256", activityKey)
      .update(JSON.stringify([root, cwd, input.stepId, call.itemId]))
      .digest("hex");
    const state = finished.length === 0 ? "started" : tool.error === true ? "failed" : "finished";
    activities.push({
      id: `agenttrail/${id}`,
      kind: "agenttrail",
      title: safeTitle(tool.name, state),
      time: DateTime.formatIso(DateTime.makeUnsafe(at)),
      actor: actors[session.actor],
      stepId: input.stepId,
    });
  }
  return activities.length > 0
    ? { status: "linked", activities: activities.toSorted((a, b) => b.time.localeCompare(a.time)) }
    : unlinked;
}
