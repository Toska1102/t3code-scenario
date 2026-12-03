import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { TrimmedNonEmptyString } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import packageJson from "../package.json" with { type: "json" };
import * as ServerConfig from "./config.ts";
import { expandHomePath } from "./os-jank.ts";
import { ignoreMacosTypeOfServiceEinval } from "./outboundHttp.ts";
import * as ProcessRunner from "./processRunner.ts";

const command = Command.make("agent-workbench", {
  baseDir: Flag.String("base-dir").pipe(
    Flag.withSchema(TrimmedNonEmptyString),
    Flag.withDescription("Override ~/.t3-workbench."),
    Flag.optional,
  ),
  backupTo: Flag.String("backup-to").pipe(
    Flag.withSchema(TrimmedNonEmptyString),
    Flag.withDescription("Copy stopped Workbench data into a new rollback home and exit."),
    Flag.optional,
  ),
  port: Flag.Int("port").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 }))),
    Flag.withDefault(ServerConfig.DEFAULT_PORT),
  ),
  staticDir: Flag.String("static-dir").pipe(Flag.withSchema(TrimmedNonEmptyString), Flag.optional),
  checkInstall: Flag.Boolean("check-install").pipe(
    Flag.withDescription(
      "Start and verify the runtime in the supplied scratch data directory, then exit.",
    ),
    Flag.withDefault(false),
  ),
  noBrowser: Flag.Boolean("no-browser").pipe(
    Flag.withDescription("Print the local Workbench URL without opening a browser."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Run Agent Workbench on 127.0.0.1."),
  Command.withHandler(
    Effect.fn("Workbench.serve")(function* (flags) {
      const path = yield* Path.Path;
      const home = yield* HostProcess.HomeDirectory;
      const baseDir = Option.isSome(flags.baseDir)
        ? path.resolve(yield* expandHomePath(flags.baseDir.value))
        : path.join(home, ".t3-workbench");
      if (flags.checkInstall && (Option.isNone(flags.baseDir) || Option.isSome(flags.backupTo))) {
        return yield* new CliError.UserError({
          cause: undefined,
          userMessage:
            "Install verification requires a fresh --base-dir and cannot run with --backup-to.",
        });
      }
      if (Option.isSome(flags.backupTo)) {
        const destination = path.resolve(yield* expandHomePath(flags.backupTo.value));
        const { backup } = yield* Effect.promise(() => import("./workbench/workbenchData.ts"));
        yield* backup(baseDir, destination);
        yield* Console.log(`Workbench backup saved to ${destination}`);
        return;
      }
      const fs = yield* FileSystem.FileSystem;
      if (flags.checkInstall && (yield* fs.exists(baseDir))) {
        return yield* new CliError.UserError({
          cause: undefined,
          userMessage: "Install verification requires a fresh data directory.",
        });
      }
      const cwd = yield* HostProcess.WorkingDirectory;
      const staticDir = Option.isSome(flags.staticDir)
        ? path.resolve(flags.staticDir.value)
        : yield* ServerConfig.resolveStaticDir();
      if (!staticDir || !(yield* fs.exists(path.join(staticDir, "index.html")))) {
        return yield* new CliError.UserError({
          cause: staticDir,
          userMessage: "Workbench UI is missing. Run vp run workbench:build.",
        });
      }
      const ownership = yield* Effect.promise(() => import("./serverOwnership.ts"));
      const { serverRuntimeStatePath } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
      yield* ownership.acquireServerOwnership(serverRuntimeStatePath);
      const config = yield* ServerConfig.makeLocalConfig({
        baseDir,
        cwd,
        port: flags.checkInstall ? 0 : flags.port,
        host: "127.0.0.1",
        staticDir,
        noBrowser: flags.noBrowser,
        logLevel: Option.getOrElse(yield* GlobalFlag.LogLevel, () => "Warn"),
      });
      const { runWorkbench } = yield* Effect.promise(() => import("./workbenchStandalone.ts"));
      const runtime = runWorkbench(flags.checkInstall).pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
      );
      return yield* flags.checkInstall ? runtime.pipe(Effect.timeout("30 seconds")) : runtime;
    }),
  ),
);

if (import.meta.main) {
  ignoreMacosTypeOfServiceEinval();
  if (process.argv[2] === "__document-text") {
    const { runDocumentTextWorker } = await import("./provider/documentTextWorker.ts");
    await runDocumentTextWorker(process.argv[3]!, process.argv[4]!);
  } else if (process.argv[2] === "__managed-chatgpt-token") {
    const { runManagedChatGptTokenCli } = await import("./cli/managedChatGptToken.ts");
    await runManagedChatGptTokenCli(process.argv.slice(3));
  } else if (process.argv[2] === "acp-mcp-bridge" || process.argv[2] === "acp-mcp-call") {
    const { runAcpMcpCliFastPath } = await import("./mcp/AcpMcpStdioBridge.ts");
    await runAcpMcpCliFastPath(process.argv[2], process.argv.slice(3));
  } else {
    Command.run(command, { version: packageJson.version }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(ProcessRunner.layer, NodeCrypto.layer).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
      NodeRuntime.runMain,
    );
  }
}
