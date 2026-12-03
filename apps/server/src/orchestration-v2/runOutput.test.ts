import {
  WorkbenchGoalLeafFinalSubmission,
  WorkbenchGoalLeafResult,
  WorkbenchGoalLeafSubmission,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { jsonSchemaOf } from "../workflows/workflow.ts";
import { checkOutput, outputRequestProblem } from "./runOutput.ts";

const open = { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] };
const closed = { ...open, additionalProperties: false };

it.effect("a closed schema turns down a key it does not name, and an open one keeps it", () =>
  Effect.gen(function* () {
    const extra = '{"verdict":"merge","note":"kept"}';
    assert.deepStrictEqual(yield* checkOutput(open, extra), Result.succeed(JSON.parse(extra)));
    const rejected = yield* checkOutput(closed, extra);
    assert.isTrue(Result.isFailure(rejected));
    assert.isTrue(Result.isSuccess(yield* checkOutput(closed, '{"verdict":"merge"}')));
  }),
);

it("accepts the Workbench leaf schema at provider launch", () => {
  assert.isNull(
    outputRequestProblem(jsonSchemaOf(WorkbenchGoalLeafResult, true), { text: "Read evidence" }),
  );
});

it.effect("separates evidence reads from final delivery while replaying legacy read requests", () =>
  Effect.gen(function* () {
    const request = {
      needsInput: false,
      text: "Read upstream evidence",
      evidenceRequests: [
        {
          reference: {
            projectId: "project",
            taskId: "task",
            stepId: "research",
            attempt: 1,
            blockId: "finding",
            sourceRevision: 2,
            version: 2,
            digest: "a".repeat(64),
            start: 8942,
            end: 9534,
          },
          range: { start: 0, end: 2000 },
        },
      ],
    };
    const initial = jsonSchemaOf(WorkbenchGoalLeafSubmission, true);
    const final = jsonSchemaOf(WorkbenchGoalLeafFinalSubmission, true);
    const canonical = JSON.stringify({ action: "read_evidence", ...request });
    const legacy = JSON.stringify({ version: 2, ...request });
    assert.isTrue(Result.isSuccess(yield* checkOutput(initial, canonical)));
    assert.isTrue(Result.isSuccess(yield* checkOutput(initial, legacy)));
    assert.isTrue(Result.isFailure(yield* checkOutput(final, canonical)));
    assert.isTrue(Result.isFailure(yield* checkOutput(final, legacy)));
    assert.isTrue(
      Result.isSuccess(
        yield* checkOutput(
          final,
          JSON.stringify({
            action: "request_clarification",
            needsInput: true,
            text: "Which source is required?",
          }),
        ),
      ),
    );
  }),
);

it("a command its provider runs itself cannot be asked for a result", () => {
  for (const text of ["/compact", "/goal Review the changes"]) {
    assert.include(outputRequestProblem(open, { text }) ?? "", "command");
  }
  assert.isNull(outputRequestProblem(open, { text: "Review the changes" }));
});
