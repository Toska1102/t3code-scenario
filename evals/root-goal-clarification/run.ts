import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { WorkbenchGoalExecutionAnswers, WorkbenchGoalLeafSubmission } from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { jsonSchemaOf } from "../../apps/server/src/workflows/workflow.ts";
import { proxyConfig } from "../shared/proxy.ts";
import { cases } from "./cases.ts";
import { grade } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string" },
    baseline: { type: "string" },
    case: { type: "string" },
    samples: { type: "string", default: "3" },
  },
});
const { out, model } = values;
const samples = Number(values.samples);
const fixtures = cases.filter((entry) => !values.case || entry.id === values.case);
if (!out || !model || !fixtures.length || !Number.isSafeInteger(samples) || samples < 1) {
  throw new Error(
    "Use --out <directory> --model <configured model> [--case <id>] [--samples <count>] [--baseline <results.json>].",
  );
}
const Results = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      model: Schema.String,
      sample: Schema.Number,
      text: Schema.String,
      problems: Schema.Array(Schema.String),
      tokens: Schema.Number,
    }),
  ),
);
const Response = Schema.fromJsonString(
  Schema.Struct({
    output: Schema.Array(
      Schema.Struct({
        type: Schema.String,
        content: Schema.optional(
          Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) })),
        ),
      }),
    ),
    usage: Schema.optional(Schema.Struct({ total_tokens: Schema.optional(Schema.Number) })),
  }),
);
const decodeResponse = Schema.decodeUnknownEffect(Response);
const encodeSummary = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeResults = Schema.encodeEffect(Results);
const decodeResults = Schema.decodeUnknownEffect(Results);
const summarize = (rows: typeof Results.Type) =>
  fixtures.map((entry) => {
    const selected = rows.filter((row) => row.id === entry.id && row.model === model);
    const failures = selected.filter((row) => row.problems.length > 0).length;
    return {
      id: entry.id,
      samples: selected.length,
      failures,
      passed: selected.length > 0 && failures * 2 < selected.length,
    };
  });
const proxy = proxyConfig();
await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const client = yield* HttpClient.HttpClient;
    const rows: Array<(typeof Results.Type)[number]> = [];
    yield* fs.makeDirectory(out, { recursive: true });
    for (const entry of fixtures) {
      for (let sample = 0; sample < samples; sample++) {
        const schema =
          entry.stage === "leaf"
            ? jsonSchemaOf(WorkbenchGoalLeafSubmission)
            : jsonSchemaOf(WorkbenchGoalExecutionAnswers);
        const response = yield* HttpClientRequest.post(`${proxy.url}/responses`).pipe(
          HttpClientRequest.setHeaders(proxy.headers),
          HttpClientRequest.bodyJson({
            model,
            input: [{ role: "user", content: entry.prompt }],
            text: { format: { type: "json_schema", name: "goal_result", strict: true, schema } },
            store: false,
          }),
          Effect.flatMap(client.execute),
        );
        yield* HttpClientResponse.filterStatus(response, (status) => status === 200);
        const decoded = yield* decodeResponse(yield* response.text);
        const text = decoded.output
          .filter((item) => item.type === "message")
          .flatMap((item) => (item.content ?? []).map((part) => part.text ?? ""))
          .join("");
        rows.push({
          id: entry.id,
          model,
          sample,
          text,
          problems: grade(entry, text),
          tokens: decoded.usage?.total_tokens ?? 0,
        });
        yield* fs.writeFileString(path.join(out, "results.json"), yield* encodeResults(rows));
      }
    }
    const baseline = values.baseline
      ? summarize(yield* decodeResults(yield* fs.readFileString(values.baseline)))
      : undefined;
    const summary = {
      model,
      cases: summarize(rows),
      baseline,
      tokens: rows.reduce((total, row) => total + row.tokens, 0),
      cost: "Use the configured provider's recorded billing; token counts are not a price estimate.",
    };
    const encoded = yield* encodeSummary(summary);
    yield* fs.writeFileString(path.join(out, "summary.json"), encoded);
    yield* Console.log(encoded);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))),
);
