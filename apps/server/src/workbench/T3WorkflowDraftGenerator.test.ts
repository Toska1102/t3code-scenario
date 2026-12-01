import { ProviderInstanceId } from "@t3tools/contracts";
import type { Runner } from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";
import { expect, it } from "vite-plus/test";
import { createT3WorkflowDraftGenerator } from "./T3WorkflowDraftGenerator.ts";

it("interrupts the T3 runner when draft generation is cancelled", async () => {
  const started = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<void>();
  const runner: Runner = () =>
    Effect.sync(() => started.resolve()).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() => Effect.sync(() => interrupted.resolve())),
    );
  const generator = createT3WorkflowDraftGenerator({
    runner,
    cwd: "/project",
    project: { id: "project", name: "Project", teamId: "team" },
    modelSelection: { instanceId: ProviderInstanceId.make("writer"), model: "fixture" },
  });
  const controller = new AbortController();
  const pending = generator.generate({
    signal: controller.signal,
    draft: {
      id: "workflow",
      revision: 1,
      name: "Review",
      description: "Review",
      status: "draft",
      inputFields: [],
      deliverable: "Report",
      memberIds: [],
      steps: [],
      baseVersionNumber: null,
      lastConfirmedVersionNumber: null,
      lastConfirmedRevision: null,
    },
    teamGraph: { teamId: "team", teamName: "Team", revision: 1, nodes: [] },
    coverage: { candidateIds: [], autoIncludedIds: [], appliedReviewRules: [] },
  });
  const rejected = expect(pending).rejects.toBeDefined();
  await started.promise;
  controller.abort();
  await rejected;
  await interrupted.promise;
});
