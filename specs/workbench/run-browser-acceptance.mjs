import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { createServer } from "vite-plus";
import * as NodeTimersPromises from "node:timers/promises";

const repo = NodePath.resolve(import.meta.dirname, "../..");
const web = NodePath.join(repo, "apps/workbench-web");
const requireWeb = NodeModule.createRequire(NodePath.join(web, "package.json"));
const ip = "127.0.0.1";
const story46 = process.argv.includes("--story-46");
const withAgentTrail = process.argv.includes("--agenttrail");
const executionClarification = process.argv.includes("--execution-clarification");
NodeAssert.ok(
  !executionClarification ||
    (!story46 &&
      !withAgentTrail &&
      !process.argv.includes("--manual-dispatch") &&
      !process.argv.includes("--branch-recovery") &&
      ![
        "WORKBENCH_TEST_CLARIFICATION",
        "WORKBENCH_TEST_GOAL_REVIEW",
        "WORKBENCH_TEST_DELIVERY_RECOVERY",
      ].some((name) => process.env[name] === "1")),
  "--execution-clarification runs separately from planning clarification, manual dispatch, review and recovery variants",
);
NodeAssert.ok(
  !story46 || !withAgentTrail,
  "--story-46 and --agenttrail require different Pi setups",
);
const story46Model = process.env.WORKBENCH_TEST_PI_MODEL_ID;
const story46DefaultModel = process.env.WORKBENCH_TEST_PI_DEFAULT_MODEL_ID;
const story46ModelsFile = process.env.WORKBENCH_TEST_PI_MODELS_FILE;
if (story46) {
  const modelIdPattern = /^[^/\s]+\/\S+$/u;
  NodeAssert.match(
    story46Model ?? "",
    modelIdPattern,
    "--story-46 requires WORKBENCH_TEST_PI_MODEL_ID with the exact Pi provider/model ID",
  );
  NodeAssert.match(
    story46DefaultModel ?? "",
    modelIdPattern,
    "--story-46 requires WORKBENCH_TEST_PI_DEFAULT_MODEL_ID with a second available Pi model",
  );
  NodeAssert.notEqual(
    story46Model,
    story46DefaultModel,
    "The live test requires a distinct Pi default model",
  );
  NodeAssert.ok(story46ModelsFile, "--story-46 requires WORKBENCH_TEST_PI_MODELS_FILE");
}
const state = await NodeFSP.realpath(
  await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-workbench-browser-")),
);
const credential = NodeCrypto.randomBytes(32).toString("hex");
const manualDispatch = story46 || withAgentTrail || process.argv.includes("--manual-dispatch");
const story46Home = NodePath.join(state, "story-46-home");
const story46Config = story46
  ? {
      modelId: story46Model,
      defaultModelId: story46DefaultModel,
      modelsFile: NodePath.resolve(story46ModelsFile),
      executable: process.env.WORKBENCH_TEST_PI_EXECUTABLE || "pi",
      piDir: NodePath.join(story46Home, ".pi", "agent"),
    }
  : null;
const interruption = new AbortController();
const manualWorkspace = NodePath.join(state, "project-workspace");

async function freePort(count = 1) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const listeners = [];
    try {
      let base = 0;
      for (let offset = 0; offset < count; offset++) {
        const listener = NodeNet.createServer();
        listener.listen(offset === 0 ? 0 : base + offset, ip);
        await NodeEvents.once(listener, "listening");
        listeners.push(listener);
        if (offset === 0) base = listener.address().port;
      }
      return base;
    } catch (error) {
      if (error.code !== "EADDRINUSE" && error.code !== "ERR_SOCKET_BAD_PORT") throw error;
    } finally {
      await Promise.all(
        listeners.map((listener) => new Promise((resolve) => listener.close(resolve))),
      );
    }
  }
  throw new Error("Could not reserve a free loopback port range");
}

let apiPort;
let apiOrigin;
let backend;
let frontend;
let map;
let probe;
let agentTrail;
function startChild(command, args, options) {
  const child = NodeChildProcess.spawn(command, args, options);
  child.once("error", () => {});
  return child;
}

async function startMap() {
  const { prepareAgentTrail } = await import("./agenttrail-browser.mjs");
  agentTrail = await prepareAgentTrail(state, manualWorkspace);
  // Map also looks for sibling boards on the next fourteen ports.
  const port = await freePort(15);
  agentTrail.port = port;
  map = startChild(
    process.execPath,
    [agentTrail.cli, manualWorkspace, "--no-open", "--port", String(port)],
    {
      cwd: manualWorkspace,
      env: {
        PATH: process.env.PATH,
        HOME: agentTrail.home,
        USERPROFILE: agentTrail.home,
        AGENTTRAIL_PORT: String(port),
        AGENTTRAIL_PORT_BASE: String(port),
      },
      stdio: "ignore",
    },
  );
  const deadline = Date.now() + 20_000;
  while (
    Date.now() < deadline &&
    map.pid !== undefined &&
    map.exitCode === null &&
    map.signalCode === null
  ) {
    interruption.signal.throwIfAborted();
    const identity = await fetch(`http://${ip}:${port}/whoami`, {
      signal: AbortSignal.timeout(1_000),
    })
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null);
    if (identity?.repoPath === manualWorkspace && identity.port === port) return;
    await NodeTimersPromises.setTimeout(200);
  }
  throw new Error(
    "Official AgentTrail Map did not identify the disposable workspace on its assigned port",
  );
}
function isolatedProviderEnv(home, piDir) {
  return {
    HOME: home,
    USERPROFILE: home,
    PI_CODING_AGENT_DIR: piDir,
    CODEX_HOME: NodePath.join(home, ".codex"),
    CLAUDE_CONFIG_DIR: NodePath.join(home, ".claude"),
    XDG_CONFIG_HOME: NodePath.join(home, ".config"),
    XDG_DATA_HOME: NodePath.join(home, ".local", "share"),
    XDG_STATE_HOME: NodePath.join(home, ".local", "state"),
    XDG_CACHE_HOME: NodePath.join(home, ".cache"),
  };
}

async function startBackend(origin) {
  backend = startChild(
    process.execPath,
    [
      "src/bin.ts",
      "serve",
      "--no-browser",
      "--host",
      ip,
      "--port",
      String(apiPort),
      "--base-dir",
      state,
      "--dev-url",
      origin,
    ],
    {
      cwd: NodePath.join(repo, "apps/server"),
      env: {
        ...(story46Config
          ? { PATH: process.env.PATH, T3CODE_TELEMETRY_ENABLED: "false" }
          : process.env),
        ...(agentTrail && { AGENTTRAIL_PORT: "", AGENTTRAIL_PORT_BASE: "" }),
        ...((agentTrail || story46Config) &&
          isolatedProviderEnv(
            agentTrail?.home ?? story46Home,
            (agentTrail ?? story46Config).piDir,
          )),
        T3CODE_DEV_AUTH_TOKEN: credential,
      },
      stdio: "ignore",
    },
  );
  const deadline = Date.now() + 120_000;
  for (;;) {
    interruption.signal.throwIfAborted();
    if (backend.pid === undefined || backend.exitCode !== null || backend.signalCode !== null)
      throw new Error("Isolated T3 server exited before readiness");
    const response = await fetch(`${apiOrigin}/api/auth/session`, {
      signal: AbortSignal.timeout(2_000),
    }).catch(() => null);
    if (response?.ok && (await response.json()).authenticated === false) break;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the isolated T3 auth route");
    await NodeTimersPromises.setTimeout(250);
  }
}
async function stopChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = NodeEvents.once(child, "exit");
  child.kill("SIGTERM");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    await closed;
  } finally {
    clearTimeout(timeout);
  }
}

// Let an interrupted run reach the same cleanup as a failed assertion.
const interrupt = () => {
  interruption.abort(new Error("Browser acceptance interrupted"));
  probe?.kill("SIGTERM");
};
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
try {
  if (manualDispatch) await NodeFSP.mkdir(manualWorkspace);
  if (story46Config) {
    await NodeFSP.mkdir(story46Config.piDir, { recursive: true, mode: 0o700 });
    const userdata = NodePath.join(state, "userdata");
    await NodeFSP.mkdir(userdata);
    // These providers are enabled on fresh installs and would otherwise probe local credentials.
    await NodeFSP.writeFile(
      NodePath.join(userdata, "settings.json"),
      JSON.stringify({
        providerInstances: {
          codex: { driver: "codex", enabled: false },
          claudeAgent: { driver: "claudeAgent", enabled: false },
        },
      }),
      { flag: "wx", mode: 0o600 },
    );
  }
  if (withAgentTrail) await startMap();
  apiPort = await freePort();
  apiOrigin = `http://${ip}:${apiPort}`;
  frontend = await createServer({
    root: web,
    logLevel: "error",
    server: { host: ip, port: 0, proxy: { "/api": apiOrigin } },
  });
  await frontend.listen();
  const origin = `http://${ip}:${frontend.httpServer.address().port}`;
  interruption.signal.throwIfAborted();
  await startBackend(origin);
  interruption.signal.throwIfAborted();
  probe = startChild(
    process.execPath,
    [
      NodePath.join(
        import.meta.dirname,
        process.argv.includes("--root-goal") || manualDispatch || executionClarification
          ? "root-goal-browser.mjs"
          : "session-browser.mjs",
      ),
    ],
    {
      stdio: ["inherit", "inherit", "inherit", "ipc"],
      env: {
        ...(story46Config
          ? {
              PATH: process.env.PATH,
              HOME: process.env.HOME,
              USERPROFILE: process.env.USERPROFILE,
              LOCALAPPDATA: process.env.LOCALAPPDATA,
              XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
              PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
            }
          : process.env),
        ...(agentTrail && { DEBUG: "", NODE_DEBUG: "", PWDEBUG: "" }),
        WORKBENCH_PLAYWRIGHT: requireWeb.resolve("playwright"),
        WORKBENCH_TEST_STORY_46: story46Config ? JSON.stringify(story46Config) : "",
        WORKBENCH_TEST_ORIGIN: origin,
        WORKBENCH_TEST_EXECUTION_CLARIFICATION: executionClarification ? "1" : "",
        ...(executionClarification && {
          WORKBENCH_TEST_EXECUTION_DB: NodePath.join(state, "userdata", "statev2.sqlite"),
        }),
        ...(manualDispatch && { WORKBENCH_TEST_MANUAL_WORKSPACE: manualWorkspace }),
        WORKBENCH_TEST_AGENTTRAIL: agentTrail
          ? JSON.stringify({
              extension: agentTrail.extension,
              piDir: agentTrail.piDir,
              port: agentTrail.port,
            })
          : "",
        ...(process.argv.includes("--branch-recovery") && {
          WORKBENCH_TEST_RECOVERY_DB: NodePath.join(state, "userdata", "statev2.sqlite"),
        }),
        WORKBENCH_TEST_CREDENTIAL: credential,
      },
    },
  );
  if (process.env.WORKBENCH_TEST_RESTART === "1") {
    probe.once("message", (message) => {
      if (message !== "restart") return;
      void stopChild(backend)
        .then(() => startBackend(origin))
        .then(
          () => probe.send("ready"),
          () => probe.send("restart-failed"),
        );
    });
  }
  const [code] = await NodeEvents.once(probe, "exit");
  if (interruption.signal.aborted || code !== 0) process.exitCode = 1;
} finally {
  try {
    const cleaned = await Promise.allSettled([
      stopChild(probe),
      stopChild(backend),
      stopChild(map),
      frontend?.close(),
    ]);
    if (cleaned.some((result) => result.status === "rejected")) {
      console.error("A browser acceptance process or server did not clean up normally");
      process.exitCode = 1;
    }
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    await NodeFSP.rm(state, { recursive: true, force: true });
  }
}
