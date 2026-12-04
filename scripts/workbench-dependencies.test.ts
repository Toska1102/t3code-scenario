import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import ts from "typescript-legacy";

const core = "packages/workbench-core/src/";
const domain = `${core}tasks/domain/GoalPlan.ts`;
const reviewDomain = `${core}tasks/workbenchReview.ts`;
const goalPersistence = `${core}tasks/application/GoalPersistence.ts`;
const goalExecution = "apps/server/src/workbench/WorkbenchGoalExecution.ts";
const goalComposition = "apps/server/src/workbench/workbenchGoalLayers.ts";
const reviewContract = "packages/contracts/src/workbenchTaskDetail.ts";

function layerOf(file: string) {
  if (
    (file.startsWith(core) && file.includes("/domain/")) ||
    file === reviewDomain ||
    file === `${core}teams/organization/Organization.ts`
  ) {
    return "domain";
  }
  if (
    (file.startsWith(core) && file.includes("/application/")) ||
    file === `${core}teams/organization/SaveOrganization.ts` ||
    file === `${core}tasks/workbenchReviewService.ts`
  ) {
    return "application";
  }
  if (file.startsWith(core)) return "core";
  if (file.startsWith("packages/contracts/src/workbench")) return "contracts";
  if (file.startsWith("packages/workbench-contracts/")) return "contracts";
  if (file.startsWith("packages/workbench-adapters/src/http/")) return "inbound";
  if (file.startsWith("packages/workbench-adapters/src/yaml/")) return "yaml";
  if (file.startsWith("packages/workbench-adapters/")) return "outbound";
  if (file.startsWith("apps/workbench-web/")) return "web";
  if (file.startsWith("apps/server/")) return "server";
  return "external";
}

function allowsDependency(from: string, target: string, specifier: string): boolean {
  const to = layerOf(target);
  if (
    from === goalExecution &&
    (target === goalComposition || to === "outbound" || specifier === "node:sqlite")
  ) {
    return false;
  }
  switch (layerOf(from)) {
    case "domain":
      return (
        to === "domain" ||
        (from === reviewDomain && target === reviewContract) ||
        (from === `${core}projects/domain/ProjectActivity.ts` &&
          target === "packages/workbench-contracts/src/projectActivity.ts")
      );
    case "application":
      return (
        to === "domain" ||
        to === "application" ||
        (from === `${core}projects/application/Projects.ts` &&
          target === "packages/workbench-contracts/src/projectActivity.ts") ||
        (from === goalPersistence &&
          (to === "contracts" ||
            specifier === "@t3tools/contracts" ||
            specifier === "@t3tools/shared/telemetryId" ||
            specifier === "effect/PubSub" ||
            target === reviewDomain)) ||
        /^effect\/(?:Context|DateTime|Effect|Layer|Schema|crypto\/SecureRandom)$/.test(specifier)
      );
    case "web":
      if (to === "yaml") return specifier === "@t3tools/workbench-adapters/organization-yaml";
      return to !== "server" && to !== "outbound" && to !== "inbound";
    case "core":
      if (specifier.startsWith("node:")) return false;
      return to !== "server" && to !== "outbound" && to !== "inbound" && to !== "yaml";
    case "contracts":
      return to !== "server" && to !== "outbound" && to !== "inbound" && to !== "yaml";
    case "inbound":
      return to !== "server" && to !== "web" && to !== "outbound" && to !== "yaml";
    case "outbound":
    case "yaml":
      return (
        to !== "server" &&
        to !== "web" &&
        (to !== "inbound" || from === "packages/workbench-adapters/src/index.ts")
      );
    default:
      return true;
  }
}

function imports(file: string, source: string): ReadonlySet<string> {
  const specifiers = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal);
    } else if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      add(node.moduleReference.expression);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  const add = (node: ts.Node | undefined) => {
    if (node && ts.isStringLiteralLike(node)) specifiers.add(node.text);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
  return specifiers;
}

function dependencyProblems(
  sources: ReadonlyMap<string, string>,
  root = "/workbench-fixture",
): string[] {
  const problems: string[] = [];
  const host = {
    fileExists: (file: string) =>
      (file.startsWith(`${root}/`) && sources.has(file.slice(root.length + 1))) ||
      ts.sys.fileExists(file),
    readFile: ts.sys.readFile,
    realpath: (file: string) => ts.sys.realpath?.(file) ?? file,
  };
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const cache = ts.createModuleResolutionCache(root, (file) => file, options);
  const graph = new Map<string, string[]>();
  for (const [file, source] of sources) {
    const edges: string[] = [];
    graph.set(file, edges);
    const from = layerOf(file);
    for (const specifier of imports(file, source)) {
      const resolved = ts.resolveModuleName(specifier, `${root}/${file}`, options, host, cache)
        .resolvedModule?.resolvedFileName;
      const target = resolved?.startsWith(`${root}/`) ? resolved.slice(root.length + 1) : specifier;
      const sourcePackage = file.split("/", 2).join("/");
      const targetPackage = target.split("/", 2).join("/");
      const workbenchPackage =
        /^(?:packages\/workbench-(?:core|contracts|adapters)|apps\/workbench-web)$/.test(
          targetPackage,
        );
      if (specifier.startsWith(".") && sourcePackage !== targetPackage && workbenchPackage) {
        problems.push(`Cross-package source import: ${file} -> ${target}`);
      }
      if (/^@t3tools\/workbench-(?:core|contracts|adapters)(?:\/|$)/.test(specifier) && !resolved) {
        problems.push(`Unresolved Workbench package import: ${file} -> ${specifier}`);
      }
      if (!allowsDependency(file, target, specifier)) {
        problems.push(`Forbidden ${from} dependency: ${file} -> ${target}`);
      }
      if (sources.has(target)) edges.push(target);
    }
  }

  const visited = new Set<string>();
  const active = new Map<string, number>();
  const stack: string[] = [];
  const visit = (file: string): void => {
    const start = active.get(file);
    if (start !== undefined) {
      problems.push(`Workbench dependency cycle: ${[...stack.slice(start), file].join(" -> ")}`);
      return;
    }
    if (visited.has(file)) return;
    visited.add(file);
    active.set(file, stack.length);
    stack.push(file);
    for (const target of graph.get(file) ?? []) visit(target);
    stack.pop();
    active.delete(file);
  };
  for (const file of graph.keys()) visit(file);
  return problems;
}

it("rejects a SQLite import from the domain", () => {
  assert.deepEqual(
    dependencyProblems(new Map([[domain, 'import { DatabaseSync } from "node:sqlite";']])),
    [`Forbidden domain dependency: ${domain} -> node:sqlite`],
  );
});

it("rejects a dynamically imported concrete Provider from the application", () => {
  const application = `${core}tasks/application/PlanningContext.ts`;
  const adapter = "apps/server/src/workbench/t3AgentConnections.ts";
  const reverseImport = "../../../../../apps/server/src/workbench/t3AgentConnections.ts";
  assert.deepEqual(
    dependencyProblems(
      new Map([
        [application, `const load = () => import("${reverseImport}");`],
        [adapter, "export const provider = 1;"],
      ]),
    ),
    [`Forbidden application dependency: ${application} -> ${adapter}`],
  );
});

it("keeps goal execution independent of its persistence composition", () => {
  assert.deepEqual(
    dependencyProblems(
      new Map([
        [goalExecution, 'import { layerPersistence } from "./workbenchGoalLayers.ts";'],
        [goalComposition, "export const layerPersistence = {};"],
      ]),
    ),
    [`Forbidden server dependency: ${goalExecution} -> ${goalComposition}`],
  );
});

it("rejects a relative import across Workbench package boundaries", () => {
  const adapter = "packages/workbench-adapters/src/sqlite/fixture.ts";
  assert.deepEqual(
    dependencyProblems(
      new Map([
        [
          adapter,
          'import type { Plan } from "../../../workbench-core/src/tasks/domain/GoalPlan.ts";',
        ],
        [domain, "export type Plan = string;"],
      ]),
    ),
    [`Cross-package source import: ${adapter} -> ${domain}`],
  );
});

it("rejects a cycle even when both imports stay inside the domain", () => {
  const output = `${core}tasks/domain/GoalOutput.ts`;
  assert.deepEqual(
    dependencyProblems(
      new Map([
        [domain, 'export { result } from "./GoalOutput.ts";'],
        [output, 'import type { Plan } from "./GoalPlan.ts";'],
      ]),
    ),
    [`Workbench dependency cycle: ${domain} -> ${output} -> ${domain}`],
  );
});

it.live("keeps standalone Workbench source dependencies directed and acyclic", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.resolve(yield* path.fromFileUrl(new URL("../", import.meta.url)));
    const sources = new Map<string, string>();
    for (const directory of [
      "packages/workbench-core/src",
      "packages/workbench-adapters/src",
      "packages/workbench-contracts/src",
      "apps/workbench-web/src",
      "apps/workbench-web/features",
      "apps/server/src/workbench",
    ]) {
      const entries = yield* fs.readDirectory(path.join(root, directory), { recursive: true });
      for (const entry of entries.sort()) {
        if (
          !/\.[cm]?tsx?$/.test(entry) ||
          /(?:\.test\.|\.testkit\.|\.d\.ts$|(?:^|\/)(?:test-support|testUtils|__tests__)\/)/.test(
            entry,
          )
        ) {
          continue;
        }
        const file = `${directory}/${entry}`;
        sources.set(file, yield* fs.readFileString(path.join(root, file)));
      }
    }
    for (const entry of [
      "apps/server/src/workbench-main.ts",
      "apps/server/src/workbenchStandalone.ts",
      "packages/contracts/src/workbenchGoals.ts",
    ]) {
      sources.set(entry, yield* fs.readFileString(path.join(root, entry)));
    }
    assert.deepEqual(dependencyProblems(sources, root), []);
  }).pipe(Effect.provide(NodeServices.layer)),
);
